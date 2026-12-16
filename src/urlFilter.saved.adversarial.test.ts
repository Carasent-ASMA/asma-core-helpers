import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'

import { JSDOM } from 'jsdom'
import type { PlaceStore } from './place.ts'

const globalDom = new JSDOM('', { url: 'https://dev.adopus.no/home', pretendToBeVisual: true })
for (const name of ['window', 'document', 'localStorage', 'location'] as const) {
    Object.defineProperty(globalThis, name, {
        configurable: true,
        value: globalDom.window[name],
    })
}

const { finishOverlayBackInstall, installOverlayBackPopstateListener } = await import('./overlayBack.ts')
const place = await import('./place.ts')
const { SAVED_FILTER_STORAGE_SUFFIX, settingsStorage, getSavedFilterStorageKey } = await import(
    './helpers/settingsStorage.ts'
)
const urlFilterModule = await import('./urlFilter.ts')
const { createSavedFilter } = urlFilterModule
type UrlFilterModule = typeof urlFilterModule
let reloads = 0

interface Ids {
    user_id?: string
    customer_id?: string
}

interface TestWindow extends Window {
    __ASMA__SHELL__?: { auth_bindings?: { getMetadata: () => Ids } }
}

interface Env {
    win: TestWindow
    history: ReturnType<typeof place.createShellBrowserHistory>
    store: PlaceStore
    signIn: (ids: Ids) => void
    /** The document's own `urlFilter` module: a reload starts with none of the previous document's memory. */
    mod: UrlFilterModule
}

const envs: Env[] = []

function install(win: TestWindow, ids: Ids, mod: UrlFilterModule = urlFilterModule): Env {
    let current = ids
    win.__ASMA__SHELL__ = { auth_bindings: { getMetadata: () => current } }
    installOverlayBackPopstateListener(win)
    const freshEntry = place.mintHistoryKey(win)
    const history = place.createShellBrowserHistory(win)
    finishOverlayBackInstall(win, history)
    const store = place.installPlaceStore(win, history, freshEntry)
    const env = { win, history, store, signIn: (next: Ids) => (current = next), mod }
    envs.push(env)
    return env
}

function makeEnv(url = 'https://dev.adopus.no/inbox', ids: Ids = { user_id: 'u1', customer_id: 'c1' }): Env {
    return install(new JSDOM('', { url, pretendToBeVisual: true }).window, ids)
}

/** A reload: same history entry, same tab sessionStorage and origin localStorage, new document and module state. */
async function reload(env: Env, ids: Ids = { user_id: 'u1', customer_id: 'c1' }): Promise<Env> {
    return reopen(env, { url: env.win.location.href, state: env.win.history.state as unknown }, ids)
}

/** The current entry's address, so a test can come back to it later from another document. */
const entryOf = (env: Env) => ({ url: env.win.location.href, state: env.win.history.state as unknown })

/** A cross-document Back (or reload) to `entry`: same tab storage, new document and module state. */
async function reopen(
    env: Env,
    entry: ReturnType<typeof entryOf>,
    ids: Ids = { user_id: 'u1', customer_id: 'c1' },
): Promise<Env> {
    env.win.dispatchEvent(new env.win.Event('pagehide'))
    const { url } = entry
    const win = new JSDOM('', { url, pretendToBeVisual: true }).window as unknown as TestWindow
    for (const storage of ['sessionStorage', 'localStorage'] as const) {
        for (const key of Object.keys(env.win[storage])) win[storage].setItem(key, env.win[storage].getItem(key) ?? '')
    }
    win.history.replaceState(entry.state, '', url)
    const mod = (await import(`./urlFilter.ts?reload=${++reloads}`)) as UrlFilterModule
    return install(win, ids, mod)
}

/** Resolves after the place store has processed the POP caused by `history.go(delta)` (no fixed sleeps). */
function go(env: Env, delta: number): Promise<void> {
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
    search: '',
}

function inbox(env: Env, overrides: Partial<Parameters<UrlFilterModule['createUrlFilter']>[0]> = {}) {
    return env.mod.createUrlFilter<typeof DEFAULTS>({
        param: 'art.inbox',
        saved: { id: 'artifact.inbox' },
        legacyParams: ['inbox_status'],
        defaults: DEFAULTS,
        notInUrl: ['search'],
        isValidField: (key, value) => (key === 'status' ? ['all', 'unread', 'archived'].includes(String(value)) : true),
        history: env.history,
        placeStore: env.store,
        window: env.win,
        ...overrides,
    })
}

const keyFor = (user: string, customer: string, context = '') =>
    `artifact.inbox_${user}_${customer}_${context}${SAVED_FILTER_STORAGE_SUFFIX}`
const savedStatus = (env: Env, user = 'u1', customer = 'c1') => {
    const raw = env.win.localStorage.getItem(keyFor(user, customer))
    return raw === null ? null : (JSON.parse(raw) as { filters: string }).filters
}
const urlParams = (env: Env) => new URLSearchParams(env.history.location.search)

/** Storage that refuses `removeItem` (as a locked-down browser can), so Nullstill cannot rely on the removal. */
function undeletableWindow(env: Env): Window {
    const real = env.win.localStorage
    const storage = {
        getItem: (key: string) => real.getItem(key),
        setItem: (key: string, value: string) => real.setItem(key, value),
        removeItem: () => {
            throw new env.win.DOMException('denied', 'SecurityError')
        },
    }
    return { __ASMA__SHELL__: env.win.__ASMA__SHELL__, localStorage: storage, history: env.win.history } as unknown as Window
}

describe('saved list filters — adversarial (ASMA-9441)', () => {
    after(() => {
        envs.forEach((env) => place.__disposePlaceStoreForTests__(env.store))
        const defaultPlace = (globalDom.window as unknown as { __ASMA__SHELL__?: { place?: PlaceStore } })
            .__ASMA__SHELL__?.place
        if (defaultPlace) place.__disposePlaceStoreForTests__(defaultPlace)
    })

    describe('legacy params', () => {
        it('a legacy-only link that normalizes to empty stays an explicit default through scrub(), write() and Back', async () => {
            const env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))

            env.history.push('/inbox?inbox_status=status%3Ddeleted-enum')
            const filter = inbox(env)
            assert.equal(filter.hasUrlParam(), true)
            filter.scrub()
            assert.deepEqual(filter.read(), DEFAULTS, 'invalid legacy link must not fall through to saved filters')

            // Mount reflection writes the effective (default) filters: legacy param goes, intent stays.
            filter.write(filter.read())
            assert.equal(urlParams(env).has('inbox_status'), false)
            assert.equal(urlParams(env).has('art.inbox'), false)
            assert.deepEqual(filter.read(), DEFAULTS)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'remount on the same entry keeps the explicit default')

            env.history.push('/calendar')
            await go(env, -1)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'Back to the link entry restores its explicit default')
            assert.equal(savedStatus(env), 'status=unread', 'links never touch saved filters (KEEP-5)')
        })

        it('scrub() canonicalizes a legacy-only link that normalizes to empty, so a later strip cannot expose saved filters', () => {
            const env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))

            env.history.push('/inbox?inbox_status=status%3Ddeleted-enum&tab=2')
            const filter = inbox(env)
            filter.scrub()
            assert.equal(urlParams(env).has('inbox_status'), false, 'legacy param is scrubbed like the canonical one')
            assert.equal(urlParams(env).get('tab'), '2', 'unrelated params survive')
            assert.deepEqual(filter.read(), DEFAULTS)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'a new filter instance on the same entry keeps the default')
        })

        it('scrub() rewrites a valid legacy-only link to the canonical param and keeps the link value', () => {
            const env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))

            env.history.push('/inbox?inbox_status=status%3Darchived%26status%3Dbogus')
            const filter = inbox(env)
            filter.scrub()
            assert.equal(urlParams(env).has('inbox_status'), false)
            assert.equal(urlParams(env).get('art.inbox'), 'status=archived')
            assert.equal(filter.read().status, 'archived')
            assert.equal(savedStatus(env), 'status=unread')
        })

        it('the canonical param wins over a legacy param, and a valid legacy link wins over saved filters', () => {
            const env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))

            env.history.push('/inbox?inbox_status=status%3Darchived')
            assert.equal(inbox(env).read().status, 'archived')

            env.history.push('/inbox?inbox_status=status%3Darchived&art.inbox=status%3Dall')
            assert.equal(inbox(env).read().status, 'all')
        })

        it('write() drops a legacy param even when the canonical param already matches or the write is all-default', () => {
            const env = makeEnv()
            env.history.push('/inbox?art.inbox=status%3Dunread&inbox_status=status%3Darchived')
            inbox(env).write({ ...DEFAULTS, status: 'unread' })
            assert.equal(env.history.location.search, '?art.inbox=status%3Dunread')

            env.history.push('/inbox?inbox_status=status%3Darchived')
            inbox(env).write(DEFAULTS)
            assert.equal(env.history.location.search, '')
            assert.deepEqual(inbox(env).read(), DEFAULTS)
        })

        it('save() and forget() remove legacy params', () => {
            const env = makeEnv()
            env.history.push('/inbox?inbox_status=status%3Darchived')
            const filter = inbox(env)
            filter.save({ ...DEFAULTS, status: 'unread' })
            assert.equal(urlParams(env).has('inbox_status'), false)
            assert.equal(urlParams(env).get('art.inbox'), 'status=unread')

            env.history.push('/inbox?inbox_status=status%3Darchived')
            inbox(env).forget()
            assert.equal(env.history.location.search, '')
            assert.equal(savedStatus(env), null)
        })
    })

    describe('forget() and Back/Forward', () => {
        it('Back after Nullstill restores the earlier filtered entry and the earlier default entry exactly; Forward stays default', async () => {
            const env = makeEnv()

            // E1: default entry (mount reflection records the default).
            inbox(env).write(DEFAULTS)
            // E2: user picks `archived`.
            env.history.push('/inbox')
            inbox(env).save({ ...DEFAULTS, status: 'archived' })
            // E3: user picks `unread`, then presses Nullstill.
            env.history.push('/inbox')
            const e3 = inbox(env)
            e3.save({ ...DEFAULTS, status: 'unread' })
            e3.forget()
            assert.equal(savedStatus(env), null)
            assert.deepEqual(e3.read(), DEFAULTS)

            await go(env, -1)
            assert.equal(inbox(env).read().status, 'archived', 'E2 keeps its own filter after Nullstill on E3')
            assert.equal(savedStatus(env), null, 'restoring E2 does not resurrect saved filters')

            await go(env, -1)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'E1 keeps its default')

            await go(env, 2)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'Forward to the Nullstill entry stays default')
            assert.equal(urlParams(env).has('art.inbox'), false)

            env.history.push('/inbox')
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'next fresh visit opens at defaults')
        })

        it('forget() on a restored entry wins over that entry\'s earlier record on the next Back', async () => {
            const env = makeEnv()
            inbox(env).save({ ...DEFAULTS, status: 'unread' })
            env.history.push('/calendar')
            await go(env, -1)

            const restored = inbox(env)
            assert.equal(restored.read().status, 'unread')
            restored.forget()
            assert.deepEqual(restored.read(), DEFAULTS)

            env.history.push('/calendar')
            await go(env, -1)
            assert.deepEqual(inbox(env).read(), DEFAULTS)
        })
    })

    describe('remount on the same visit', () => {
        it('a new createUrlFilter instance keeps an explicit-default link and a programmatic default write', () => {
            const env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))

            env.history.push('/inbox?art.inbox=')
            inbox(env).scrub()
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'scrubbed explicit default survives a new instance')

            env.history.push('/inbox?art.inbox=status%3Darchived')
            inbox(env).write(DEFAULTS)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'a default write on a link visit survives a new instance')

            inbox(env).write({ ...DEFAULTS, status: 'archived' })
            assert.equal(inbox(env).read().status, 'archived', 'a later non-default write clears the default memory')
            inbox(env).reset()
            assert.equal(inbox(env).read().status, 'unread', 'reset() strips to a fresh visit, which opens saved filters')
        })

        it('an explicit default on one list never resets another list on the same visit', () => {
            const env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))
            env.win.localStorage.setItem(`artifact.outbox_u1_c1_${SAVED_FILTER_STORAGE_SUFFIX}`, JSON.stringify({ v: 1, filters: 'status=unread' }))
            const outbox = () => inbox(env, { param: 'art.outbox', saved: { id: 'artifact.outbox' }, legacyParams: [] })

            env.history.push('/inbox?art.inbox=')
            inbox(env).scrub()
            assert.deepEqual(inbox(env).read(), DEFAULTS)
            assert.equal(outbox().read().status, 'unread')

            const archived = () => inbox(env, { saved: { id: 'artifact.inbox', context: 'ARCHIVE' } })
            assert.deepEqual(archived().read(), DEFAULTS, 'other context has nothing saved')
            env.win.localStorage.setItem(keyFor('u1', 'c1', 'ARCHIVE'), JSON.stringify({ v: 1, filters: 'onlyMine=true' }))
            env.history.push('/inbox?art.inbox=')
            inbox(env).scrub()
            assert.equal(archived().read().onlyMine, false, 'same param, so the explicit link applies to every view')
        })

        it('a new createSavedFilter instance on the same visit reads the recorded value, not saved filters', () => {
            const env = makeEnv('https://dev.adopus.no/patient/1/consents')
            const make = () =>
                createSavedFilter({ id: 'consents.list', defaults: { active: true, declined: false }, placeStore: env.store, window: env.win })
            make().save({ active: false, declined: true })

            env.history.push('/patient/2/consents')
            assert.deepEqual(make().read(), { active: false, declined: true }, 'fresh visit opens saved filters')
            make().record({ active: true, declined: false })
            assert.deepEqual(make().read(), { active: true, declined: false }, 'remount keeps the recorded default')
            make().record({ active: false, declined: false })
            assert.deepEqual(make().read(), { active: false, declined: false }, 'remount keeps a recorded non-default')

            env.signIn({ user_id: 'u2', customer_id: 'c1' })
            assert.deepEqual(make().read(), { active: true, declined: false }, "u2 on the same entry never gets u1's visit")
        })
    })

    describe('reload vs POP', () => {
        it('reloading a default entry and popping back to it both keep that entry\'s default, not newer saved filters', async () => {
            let env = makeEnv()
            inbox(env).write(DEFAULTS)
            env.history.push('/inbox')
            inbox(env).save({ ...DEFAULTS, status: 'unread' })

            await go(env, -1)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'POP to the default entry')

            env = await reload(env)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'reload of the default entry')
            assert.equal(savedStatus(env), 'status=unread')
        })

        it('reloading a fresh visit that never recorded anything opens with saved filters', async () => {
            let env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))
            env.history.push('/inbox')
            env = await reload(env)
            assert.equal(inbox(env).read().status, 'unread')
        })

        it('reloading an entry whose explicit-default link was scrubbed keeps the default (KEEP-5 survives reload)', async () => {
            let env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))
            env.history.push('/inbox?art.inbox=')
            inbox(env).scrub()
            assert.equal(urlParams(env).has('art.inbox'), false)

            env = await reload(env)
            assert.deepEqual(inbox(env).read(), DEFAULTS)
        })

        it('reloading after Nullstill opens at defaults, even when storage refused the removal', async () => {
            let env = makeEnv()
            const filter = inbox(env, { window: undeletableWindow(env) })
            filter.save({ ...DEFAULTS, status: 'unread' })
            filter.forget()
            assert.equal(savedStatus(env), 'status=unread', 'removeItem was refused')
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'remount on the same visit')

            env = await reload(env)
            assert.deepEqual(inbox(env).read(), DEFAULTS, 'reload of the Nullstill entry')
        })

        it('reloading a default write or a programmatic write keeps the entry state over saved filters', async () => {
            let env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))
            env.history.push('/inbox')
            inbox(env).write(DEFAULTS)
            env = await reload(env)
            assert.deepEqual(inbox(env).read(), DEFAULTS)
        })

        it('Back to an entry recorded by an earlier document reads the entry record, not saved filters', async () => {
            let env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))
            inbox(env).write(DEFAULTS)
            const first = entryOf(env)
            env.history.push('/calendar')
            env = await reopen(env, first)
            assert.deepEqual(inbox(env).read(), DEFAULTS)
        })

        it('createSavedFilter: reload and Back read the entry record of an earlier document', async () => {
            let env = makeEnv('https://dev.adopus.no/patient/1/consents')
            const make = (target: Env, win: Window = target.win) =>
                target.mod.createSavedFilter({ id: 'consents.list', defaults: { active: true }, placeStore: target.store, window: win })
            make(env).save({ active: false })
            const first = entryOf(env)
            env.history.push('/patient/2/consents')
            make(env).record({ active: true })
            env = await reload(env)
            assert.deepEqual(make(env).read(), { active: true }, 'reload keeps the recorded default')

            env.history.push('/patient/3/consents')
            const nullstill = make(env, undeletableWindow(env))
            nullstill.forget()
            assert.deepEqual(make(env).read(), { active: true }, 'remount after a refused removal')
            env = await reload(env)
            assert.deepEqual(make(env).read(), { active: true }, 'reload after Nullstill')

            env = await reopen(env, first)
            assert.deepEqual(make(env).read(), { active: false }, 'Back to the first document entry')
        })
    })

    describe('resetIfCarriedOnMount() with saved', () => {
        it('a carried param is stripped and the fresh visit falls back to saved filters without touching storage', () => {
            const env = makeEnv('https://dev.adopus.no/tasks')
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))

            env.history.push('/tasks?art.inbox=status%3Darchived')
            env.history.push('/inbox?art.inbox=status%3Darchived')
            const filter = inbox(env)
            assert.equal(filter.resetIfCarriedOnMount(), true)
            assert.equal(urlParams(env).has('art.inbox'), false)
            assert.equal(filter.read().status, 'unread')
            assert.equal(savedStatus(env), 'status=unread')
            assert.equal(filter.resetIfCarriedOnMount(), false, 'only once per entry')
        })

        it('after write() on an entry, resetIfCarriedOnMount() never strips that entry', () => {
            const env = makeEnv('https://dev.adopus.no/tasks')
            env.history.push('/tasks?art.inbox=status%3Darchived')
            env.history.push('/inbox?art.inbox=status%3Darchived')
            const filter = inbox(env)
            filter.write({ ...DEFAULTS, status: 'archived' })
            assert.equal(filter.resetIfCarriedOnMount(), false)
            assert.equal(filter.read().status, 'archived')
        })
    })

    describe('storage failures', () => {
        function quotaWindow(env: Env): Window {
            const real = env.win.localStorage
            const storage = {
                getItem: (key: string) => real.getItem(key),
                removeItem: (key: string) => real.removeItem(key),
                setItem: () => {
                    throw new env.win.DOMException('The quota has been exceeded.', 'QuotaExceededError')
                },
            }
            return { __ASMA__SHELL__: env.win.__ASMA__SHELL__, localStorage: storage } as unknown as Window
        }

        it('QuotaExceededError on setItem never throws, still updates URL and entry, and leaves the previous saved value', () => {
            const env = makeEnv()
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))
            const win = quotaWindow(env)

            assert.equal(settingsStorage.set('k', 'v', win), false)
            const filter = inbox(env, { window: win })
            assert.doesNotThrow(() => filter.save({ ...DEFAULTS, status: 'archived' }))
            assert.equal(urlParams(env).get('art.inbox'), 'status=archived')
            assert.equal(filter.read().status, 'archived')
            assert.equal(savedStatus(env), 'status=unread')

            // Removal is not a write: Nullstill and all-default saves still clear storage under quota pressure.
            filter.save(DEFAULTS)
            assert.equal(savedStatus(env), null)
            env.win.localStorage.setItem(keyFor('u1', 'c1'), JSON.stringify({ v: 1, filters: 'status=unread' }))
            assert.doesNotThrow(() => filter.forget())
            assert.equal(savedStatus(env), null)
        })

        it('createSavedFilter survives QuotaExceededError and throwing getItem/removeItem', () => {
            const env = makeEnv()
            const throwing = {
                __ASMA__SHELL__: env.win.__ASMA__SHELL__,
                localStorage: {
                    getItem: () => {
                        throw new env.win.DOMException('denied', 'SecurityError')
                    },
                    setItem: () => {
                        throw new env.win.DOMException('full', 'QuotaExceededError')
                    },
                    removeItem: () => {
                        throw new env.win.DOMException('denied', 'SecurityError')
                    },
                },
            } as unknown as Window
            const filter = createSavedFilter({ id: 'consents.list', defaults: { active: true }, placeStore: env.store, window: throwing })
            assert.deepEqual(filter.read(), { active: true })
            assert.doesNotThrow(() => filter.save({ active: false }))
            assert.doesNotThrow(() => filter.forget())
            assert.equal(settingsStorage.get('x', throwing), null)
            assert.doesNotThrow(() => settingsStorage.remove('x', throwing))
        })

        it('stored JSON that is not an object is removed and read as defaults without throwing', () => {
            const env = makeEnv()
            for (const raw of ['null', '[1]', '"status=unread"', '42', 'true']) {
                env.win.localStorage.setItem(keyFor('u1', 'c1'), raw)
                assert.deepEqual(inbox(env).read(), DEFAULTS, raw)
                assert.equal(env.win.localStorage.getItem(keyFor('u1', 'c1')), null, raw)
            }
        })

        it('saves a payload of exactly 32 KiB and rejects one byte more', async () => {
            const { SAVED_FILTER_MAX_BYTES, writeSavedFilterEnvelope } = await import('./helpers/settingsStorage.ts')
            const env = makeEnv()
            const overhead = JSON.stringify({ v: 1, filters: '' }).length
            const exact = 'x'.repeat(SAVED_FILTER_MAX_BYTES - overhead)
            assert.equal(writeSavedFilterEnvelope('k', exact, env.win), true)
            assert.equal(env.win.localStorage.getItem('k')?.length, SAVED_FILTER_MAX_BYTES)
            assert.equal(writeSavedFilterEnvelope('k', `${exact}x`, env.win), false)
            assert.equal(env.win.localStorage.getItem('k')?.length, SAVED_FILTER_MAX_BYTES, 'previous value kept')
            // Bytes, not characters: a 2-byte character counts twice.
            assert.equal(writeSavedFilterEnvelope('k', `${exact.slice(1)}ø`, env.win), false)
        })

        it('settingsStorage reports false when there is no window or no storage', () => {
            assert.equal(settingsStorage.set('k', 'v', {} as Window), false)
            assert.equal(settingsStorage.get('k', {} as Window), null)
            assert.doesNotThrow(() => settingsStorage.remove('k', {} as Window))
        })
    })

    describe('context sanitization', () => {
        const sessionText = (env: Env) =>
            Object.keys(env.win.sessionStorage)
                .map((key) => `${key}=${env.win.sessionStorage.getItem(key)}`)
                .join('\n')

        it('a valid context gets its own key; invalid or over-long contexts never reach local or session storage', () => {
            const env = makeEnv()
            const make = (context?: string) =>
                createSavedFilter({ id: 'consents.list', context, defaults: { active: true }, placeStore: env.store, window: env.win })

            make('RECIPIENT').save({ active: false })
            assert.ok(env.win.localStorage.getItem(`consents.list_u1_c1_RECIPIENT${SAVED_FILTER_STORAGE_SUFFIX}`))

            const uuid = '3f2c1e9a-8b7d-4c6e-9f10-a1b2c3d4e5f6'
            const tooLong = 'A'.repeat(33)
            for (const bad of [uuid, tooLong, 'patient 42', 'p:42', 'ø', '../x']) {
                make(bad).save({ active: false })
            }
            env.win.dispatchEvent(new env.win.Event('pagehide'))
            const stored = [...Object.keys(env.win.localStorage), localStorageValues(env), sessionText(env)].join('\n')
            assert.ok(sessionText(env).includes('saved-filter:consents.list:RECIPIENT'), 'entry records were flushed')
            for (const bad of [uuid, tooLong, 'patient 42', 'p:42', 'ø', '../x']) {
                assert.equal(stored.includes(bad), false, `raw context ${bad} must not be stored`)
            }

            // Exactly 32 characters is still a valid context.
            const max = 'B'.repeat(32)
            assert.equal(getSavedFilterStorageKey({ id: 'consents.list', context: max }, env.win), `consents.list_u1_c1_${max}:filters`)
            assert.equal(getSavedFilterStorageKey({ id: 'consents.list', context: tooLong }, env.win), 'consents.list_u1_c1_:filters')
        })

        it('createUrlFilter never stores a raw invalid context in the history entry record either', () => {
            const env = makeEnv()
            const uuid = '3f2c1e9a-8b7d-4c6e-9f10-a1b2c3d4e5f6'
            inbox(env, { saved: { id: 'artifact.inbox', context: uuid } }).save({ ...DEFAULTS, status: 'unread' })
            env.win.dispatchEvent(new env.win.Event('pagehide'))
            assert.equal(sessionText(env).includes(uuid), false)
        })

        it('an invalid id saves nothing, but the entry record still works for Back', async () => {
            const env = makeEnv()
            const make = () =>
                createSavedFilter({ id: 'bad id', defaults: { active: true }, placeStore: env.store, window: env.win })
            const before = Object.keys(env.win.localStorage).length
            make().save({ active: false })
            assert.equal(Object.keys(env.win.localStorage).length, before)
            env.history.push('/elsewhere')
            await go(env, -1)
            assert.deepEqual(make().read(), { active: false })
        })

        function localStorageValues(env: Env): string {
            return Object.keys(env.win.localStorage)
                .map((key) => env.win.localStorage.getItem(key))
                .join('\n')
        }
    })

    describe('user and customer switches', () => {
        it('an empty visit record never overrides another identity on the same history entry', () => {
            const env = makeEnv()
            const filter = inbox(env)
            filter.write(DEFAULTS)
            const entryKey = env.history.location.key

            for (const [user, customer] of [['u2', 'c1'], ['u1', 'c2']]) {
                env.win.localStorage.setItem(keyFor(user, customer), JSON.stringify({ v: 1, filters: 'status=archived' }))
                env.signIn({ user_id: user, customer_id: customer })
                assert.equal(env.history.location.key, entryKey)
                assert.equal(filter.read().status, 'archived', `${user}/${customer} reads its own saved preference`)
            }

            env.signIn({ user_id: 'u1', customer_id: 'c1' })
            assert.deepEqual(filter.read(), DEFAULTS, 'the original identity retains its own visit default')
        })

        it('u1 -> u2 -> u1 and c1 -> c2 -> c1 keep every identity\'s saved filters apart through save/write/forget cycles', () => {
            const env = makeEnv()
            const fresh = () => {
                env.history.push('/inbox')
                return inbox(env)
            }

            fresh().save({ ...DEFAULTS, status: 'unread' })

            env.signIn({ user_id: 'u2', customer_id: 'c1' })
            assert.deepEqual(fresh().read(), DEFAULTS, 'u2 never sees u1 filters')
            fresh().save({ ...DEFAULTS, status: 'archived' })
            fresh().write({ ...DEFAULTS, onlyMine: true })
            assert.equal(savedStatus(env, 'u2', 'c1'), 'status=archived', 'write() never saves')

            env.signIn({ user_id: 'u1', customer_id: 'c1' })
            assert.equal(fresh().read().status, 'unread', 'u1 gets their own filters back')

            env.signIn({ user_id: 'u1', customer_id: 'c2' })
            assert.deepEqual(fresh().read(), DEFAULTS, 'u1 in tenant c2 starts at defaults')
            fresh().save({ ...DEFAULTS, onlyMine: true })
            fresh().forget()
            assert.equal(savedStatus(env, 'u1', 'c2'), null)

            env.signIn({ user_id: 'u1', customer_id: 'c1' })
            assert.equal(fresh().read().status, 'unread', 'Nullstill in c2 did not touch c1')
            env.signIn({ user_id: 'u2', customer_id: 'c1' })
            assert.equal(fresh().read().status, 'archived', 'nor u2')
            fresh().forget()
            env.signIn({ user_id: 'u1', customer_id: 'c1' })
            assert.equal(fresh().read().status, 'unread', 'u2 Nullstill did not touch u1')

            const keys = Object.keys(env.win.localStorage).filter((key) => key.endsWith(SAVED_FILTER_STORAGE_SUFFIX))
            assert.deepEqual(keys, [keyFor('u1', 'c1')])
            assert.equal(Object.keys(env.win.localStorage).some((key) => key.includes('undefined')), false)
        })

        it('a single filter instance reads the identity at call time, and Back after a user switch never shows the previous user\'s entry', async () => {
            const env = makeEnv()
            const filter = inbox(env)
            filter.save({ ...DEFAULTS, status: 'unread' })
            env.history.push('/calendar')

            env.signIn({ user_id: 'u2', customer_id: 'c1' })
            await go(env, -1)
            // The URL still carries u1's reflected filter (same as any URL); the entry record and storage do not leak.
            env.history.replace('/inbox')
            assert.deepEqual(filter.read(), DEFAULTS)
            filter.save({ ...DEFAULTS, onlyMine: true })
            assert.equal(savedStatus(env, 'u1', 'c1'), 'status=unread')
            assert.equal(savedStatus(env, 'u2', 'c1'), 'onlyMine=true')
        })

        it('signed-out identity keeps storage read/write no-ops and never writes an undefined key', () => {
            const env = makeEnv()
            inbox(env).save({ ...DEFAULTS, status: 'unread' })
            for (const ids of [{}, { user_id: 'u1' }, { customer_id: 'c1' }, { user_id: '', customer_id: 'c1' }]) {
                env.signIn(ids)
                const filter = fresh(env)
                assert.deepEqual(filter.read(), DEFAULTS)
                filter.save({ ...DEFAULTS, status: 'archived' })
                filter.forget()
            }
            assert.equal(savedStatus(env), 'status=unread', 'unknown identity never removes the real user key')
            assert.equal(Object.keys(env.win.localStorage).some((key) => key.includes('undefined') || key.includes('__')), false)

            function fresh(target: Env) {
                target.history.push('/inbox')
                return inbox(target)
            }
        })
    })
})
