import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'

import { JSDOM } from 'jsdom'

const globalDom = new JSDOM('', { url: 'https://dev.adopus.no/home', pretendToBeVisual: true })
for (const name of ['window', 'document', 'localStorage', 'location'] as const) {
    Object.defineProperty(globalThis, name, {
        configurable: true,
        value: globalDom.window[name],
    })
}

const { finishOverlayBackInstall, installOverlayBackPopstateListener } = await import('./overlayBack.ts')
const place = await import('./place.ts')
const { SAVED_FILTER_MAX_BYTES, SAVED_FILTER_SCHEMA_VERSION, SAVED_FILTER_STORAGE_SUFFIX } = await import(
    './helpers/settingsStorage.ts'
)
const { createSavedFilter, createUrlFilter } = await import('./urlFilter.ts')

interface TestWindow extends Window {
    __ASMA__SHELL__?: { auth_bindings?: { getMetadata: () => { user_id?: string; customer_id?: string } } }
}

function makeEnv(url = 'https://dev.adopus.no/inbox', ids: { user_id?: string; customer_id?: string } = { user_id: 'u1', customer_id: 'c1' }) {
    const dom = new JSDOM('', { url, pretendToBeVisual: true })
    const win = dom.window as unknown as TestWindow
    win.__ASMA__SHELL__ = { auth_bindings: { getMetadata: () => ids } }
    installOverlayBackPopstateListener(win)
    const freshEntry = place.mintHistoryKey(win)
    const history = place.createShellBrowserHistory(win as Window & typeof globalThis)
    finishOverlayBackInstall(win, history)
    const store = place.installPlaceStore(win, history, freshEntry)
    return { dom, win, history, store }
}

/** Resolves once the history (and the place store listening before it) has handled the POP; no fixed sleep. */
function popBy(env: ReturnType<typeof makeEnv>, delta: number): Promise<void> {
    return new Promise((resolve) => {
        const unlisten = env.history.listen(({ action }) => {
            if (action !== 'POP') return
            unlisten()
            resolve()
        })
        env.history.go(delta)
    })
}

const DEFAULTS = {
    status: 'all' as 'all' | 'unread' | 'archived',
    onlyMine: false,
    managerId: '',
    tags: ['default-tag'] as string[],
}

function makeInboxFilter(env: ReturnType<typeof makeEnv>, overrides: Partial<Parameters<typeof createUrlFilter<typeof DEFAULTS>>[0]> = {}) {
    return createUrlFilter({
        param: 'art.inbox',
        saved: { id: 'artifact.inbox' },
        defaults: DEFAULTS,
        notInUrl: ['managerId'],
        isValidField: (key, value) => (key === 'status' ? ['all', 'unread', 'archived'].includes(String(value)) : true),
        history: env.history,
        placeStore: env.store,
        window: env.win,
        ...overrides,
    })
}

describe('saved list filters (ASMA-9441)', () => {
    const cleanups: Array<() => void> = []

    after(() => {
        cleanups.forEach((fn) => fn())
        const defaultPlace = (globalDom.window as unknown as { __ASMA__SHELL__?: { place?: import('./place.ts').PlaceStore } })
            .__ASMA__SHELL__?.place
        if (defaultPlace) place.__disposePlaceStoreForTests__(defaultPlace)
    })

    it('saves per user/customer under :filters, reads on fresh visit, excludes notInUrl, and removes on all-default', () => {
        const env = makeEnv('https://dev.adopus.no/inbox')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))
        const filter = makeInboxFilter(env)

        const key = `artifact.inbox_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`
        filter.save({ status: 'unread', onlyMine: true, managerId: 'patient-person-42', tags: ['a'] })

        const raw = env.win.localStorage.getItem(key)
        assert.ok(raw, 'expected saved envelope in localStorage')
        assert.equal(raw.includes('patient-person-42'), false)
        assert.equal(raw.includes('managerId'), false)
        assert.deepEqual(JSON.parse(raw), {
            v: SAVED_FILTER_SCHEMA_VERSION,
            filters: 'status=unread&onlyMine=true&tags=a',
        })

        // Fresh visit (new history entry without URL param) hydrates from saved localStorage.
        env.history.push('/calendar')
        env.history.push('/inbox')
        const freshFilter = makeInboxFilter(env)
        assert.deepEqual(freshFilter.read(), {
            status: 'unread',
            onlyMine: true,
            managerId: '',
            tags: ['a'],
        })

        // Saving all-default removes the key instead of storing empty string.
        freshFilter.save(DEFAULTS)
        assert.equal(env.win.localStorage.getItem(key), null)
    })

    it('enforces two-door separation: write, scrub, reset, and resetIfCarriedOnMount never touch localStorage', () => {
        const env = makeEnv('https://dev.adopus.no/inbox')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))
        const filter = makeInboxFilter(env)

        const key = `artifact.inbox_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`
        filter.save({ ...DEFAULTS, status: 'unread' })
        const original = env.win.localStorage.getItem(key)

        filter.write({ ...DEFAULTS, status: 'archived' })
        assert.equal(env.win.localStorage.getItem(key), original)

        filter.scrub()
        assert.equal(env.win.localStorage.getItem(key), original)

        filter.reset()
        assert.equal(env.win.localStorage.getItem(key), original)

        filter.resetIfCarriedOnMount()
        assert.equal(env.win.localStorage.getItem(key), original)
    })

    it('honors KEEP-5 links (explicit values, explicit empty default, and invalid URL) for one visit only without mutating storage', () => {
        const env = makeEnv('https://dev.adopus.no/inbox')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))
        const key = `artifact.inbox_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`
        env.win.localStorage.setItem(key, JSON.stringify({ v: 1, filters: 'status=unread' }))

        // Link with explicit value wins for this visit only.
        env.history.push('/inbox?art.inbox=status%3Darchived')
        const linkFilter = makeInboxFilter(env)
        assert.equal(linkFilter.hasUrlParam(), true)
        assert.equal(linkFilter.read().status, 'archived')
        assert.equal(env.win.localStorage.getItem(key), JSON.stringify({ v: 1, filters: 'status=unread' }))

        // Explicit empty param (?art.inbox=) means default for this visit even when scrub() runs first.
        env.history.push('/inbox?art.inbox=')
        const emptyLinkFilter = makeInboxFilter(env)
        assert.equal(emptyLinkFilter.hasUrlParam(), true)
        emptyLinkFilter.scrub()
        assert.equal(emptyLinkFilter.read().status, 'all')
        assert.equal(env.win.localStorage.getItem(key), JSON.stringify({ v: 1, filters: 'status=unread' }))

        // Wholly invalid explicit URL param resolves to defaults after scrub() rather than falling through to saved.
        env.history.push('/inbox?art.inbox=status%3Ddeleted-enum')
        const invalidLinkFilter = makeInboxFilter(env)
        invalidLinkFilter.scrub()
        assert.equal(invalidLinkFilter.read().status, 'all')
        assert.equal(env.win.localStorage.getItem(key), JSON.stringify({ v: 1, filters: 'status=unread' }))

        // Subsequent fresh visit without param still restores saved filters.
        env.history.push('/inbox')
        assert.equal(makeInboxFilter(env).read().status, 'unread')
    })

    it('restores earlier default and Nullstill history entries on Back even after newer filters are saved', async () => {
        const env = makeEnv('https://dev.adopus.no/inbox')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))

        // Entry 1: user opens Inbox at defaults (no URL param) and write() records entry state.
        const initialFilter = makeInboxFilter(env)
        assert.equal(initialFilter.read().status, 'all')
        initialFilter.write(DEFAULTS)

        // Entry 2: user navigates to another visit of Inbox and saves `unread`.
        env.history.push('/calendar')
        env.history.push('/inbox')
        const secondFilter = makeInboxFilter(env)
        secondFilter.save({ ...DEFAULTS, status: 'unread' })
        assert.equal(secondFilter.read().status, 'unread')

        // POP back to Entry 1 (simulating unmounted -> remounted new filter instance): must restore defaults, NOT `unread`.
        await popBy(env, -2)
        const remountedEntry1 = makeInboxFilter(env)
        assert.equal(remountedEntry1.read().status, 'all')
        // Storage still retains `unread` for future fresh visits.
        const key = `artifact.inbox_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`
        assert.equal(env.win.localStorage.getItem(key), JSON.stringify({ v: 1, filters: 'status=unread' }))
    })

    it('forget() clears URL, deletes :filters, preserves :sorting, and resets next fresh visit to defaults', () => {
        const env = makeEnv('https://dev.adopus.no/inbox')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))
        const filter = makeInboxFilter(env, { legacyParams: ['legacy_inbox'] })

        const filterKey = `artifact.inbox_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`
        const sortKey = 'artifact.inbox_u1_c1_:sorting'
        env.win.localStorage.setItem(sortKey, '[{"id":"date","desc":true}]')

        filter.save({ ...DEFAULTS, status: 'unread' })
        assert.ok(env.win.localStorage.getItem(filterKey))

        filter.forget()
        assert.equal(env.win.localStorage.getItem(filterKey), null)
        assert.equal(env.win.localStorage.getItem(sortKey), '[{"id":"date","desc":true}]')
        assert.equal(new URLSearchParams(env.history.location.search).has('art.inbox'), false)

        env.history.push('/inbox')
        assert.equal(makeInboxFilter(env).read().status, 'all')
    })

    it('isolates users, customers, shared params with distinct saved.id, and unknown identity', () => {
        const env1 = makeEnv('https://dev.adopus.no/sessions', { user_id: 'u1', customer_id: 'c1' })
        cleanups.push(() => place.__disposePlaceStoreForTests__(env1.store))

        const active = createUrlFilter({
            param: 'sto.sessions',
            saved: { id: 'storage.sessions-active' },
            defaults: { onlyMine: false },
            history: env1.history,
            placeStore: env1.store,
            window: env1.win,
        })
        const closed = createUrlFilter({
            param: 'sto.sessions',
            saved: { id: 'storage.sessions-closed' },
            defaults: { onlyMine: false },
            history: env1.history,
            placeStore: env1.store,
            window: env1.win,
        })

        active.save({ onlyMine: true })
        env1.history.push('/sessions-closed')
        assert.equal(closed.read().onlyMine, false)

        // Different user on same localStorage sees defaults.
        env1.win.__ASMA__SHELL__ = { auth_bindings: { getMetadata: () => ({ user_id: 'u2', customer_id: 'c1' }) } }
        env1.history.push('/sessions-u2')
        assert.equal(active.read().onlyMine, false)

        // Different customer for same user sees defaults.
        env1.win.__ASMA__SHELL__ = { auth_bindings: { getMetadata: () => ({ user_id: 'u1', customer_id: 'c2' }) } }
        env1.history.push('/sessions-c2')
        assert.equal(active.read().onlyMine, false)

        // Unknown identity never writes `..._undefined_...`.
        const beforeKeys = Object.keys(env1.win.localStorage)
        env1.win.__ASMA__SHELL__ = { auth_bindings: { getMetadata: () => ({}) } }
        env1.history.push('/sessions-anon')
        assert.equal(active.read().onlyMine, false)
        active.save({ onlyMine: true })
        assert.deepEqual(Object.keys(env1.win.localStorage), beforeKeys)
    })

    it('drops stale static values, handles corrupt/future/oversized payloads, and survives blocked/quota storage', () => {
        const env = makeEnv('https://dev.adopus.no/inbox')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))
        const key = `artifact.inbox_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`

        // Stale static enum dropped while valid sibling kept.
        env.win.localStorage.setItem(key, JSON.stringify({ v: 1, filters: 'status=removed&onlyMine=true' }))
        assert.deepEqual(makeInboxFilter(env).read(), { ...DEFAULTS, status: 'all', onlyMine: true })

        // Corrupt JSON is removed and defaults returned.
        env.win.localStorage.setItem(key, '{bad-json')
        assert.equal(makeInboxFilter(env).read().status, 'all')
        assert.equal(env.win.localStorage.getItem(key), null)

        // Wrong older/invalid version is removed.
        env.win.localStorage.setItem(key, JSON.stringify({ v: 0, filters: 'status=unread' }))
        assert.equal(makeInboxFilter(env).read().status, 'all')
        assert.equal(env.win.localStorage.getItem(key), null)

        // Unknown newer schema version returns defaults WITHOUT deleting.
        const future = JSON.stringify({ v: 2, filters: 'status=unread' })
        env.win.localStorage.setItem(key, future)
        assert.equal(makeInboxFilter(env).read().status, 'all')
        assert.equal(env.win.localStorage.getItem(key), future)

        // Oversized payload (> 32 KiB) is rejected without overwriting previous valid entry.
        env.win.localStorage.setItem(key, JSON.stringify({ v: 1, filters: 'status=unread' }))
        const hugeTags = Array.from({ length: 2000 }, (_, i) => `tag-value-${i}-padding-padding`)
        assert.ok(JSON.stringify(hugeTags).length > SAVED_FILTER_MAX_BYTES)
        makeInboxFilter(env).save({ ...DEFAULTS, tags: hugeTags })
        assert.equal(env.win.localStorage.getItem(key), JSON.stringify({ v: 1, filters: 'status=unread' }))

        // Blocked localStorage getter (SecurityError) never throws and still updates URL.
        const throwingWin = {
            __ASMA__SHELL__: env.win.__ASMA__SHELL__,
            get localStorage(): Storage {
                throw new Error('SecurityError')
            },
        } as unknown as Window
        const blockedFilter = makeInboxFilter(env, { window: throwingWin })
        assert.equal(blockedFilter.read().status, 'all')
        assert.doesNotThrow(() => blockedFilter.save({ ...DEFAULTS, status: 'archived' }))
        assert.equal(new URLSearchParams(env.history.location.search).get('art.inbox'), 'status=archived')
        assert.doesNotThrow(() => blockedFilter.forget())
    })

    it('createSavedFilter supports embedded/non-URL lists with entry place precedence and Nullstill', async () => {
        const env = makeEnv('https://dev.adopus.no/patient/123/consents')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))

        const makeConsents = () =>
            createSavedFilter({
                id: 'consents.list',
                defaults: { active: true, declined: false, patientId: '' },
                notInUrl: ['patientId'],
                placeStore: env.store,
                window: env.win,
            })

        const first = makeConsents()
        assert.deepEqual(first.read(), { active: true, declined: false, patientId: '' })
        first.record({ active: true, declined: false, patientId: 'p-123' })

        // User opens another patient, changes filter -> saves without patientId.
        env.history.push('/patient/456/consents')
        const second = makeConsents()
        second.save({ active: false, declined: true, patientId: 'p-456' })
        const raw = env.win.localStorage.getItem(`consents.list_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`)
        assert.ok(raw && !raw.includes('p-456'))

        // Fresh visit to a third patient inherits the saved filters (KEEP-3: never per patient).
        env.history.push('/patient/789/consents')
        assert.deepEqual(makeConsents().read(), { active: false, declined: true, patientId: '' })

        // POP back to Entry 1 restores Entry 1's defaults rather than the newer saved filters.
        await popBy(env, -2)
        assert.deepEqual(makeConsents().read(), { active: true, declined: false, patientId: '' })

        // Nullstill clears saved filters for future fresh visits.
        makeConsents().forget()
        env.history.push('/patient/999/consents')
        assert.deepEqual(makeConsents().read(), { active: true, declined: false, patientId: '' })
    })
})
