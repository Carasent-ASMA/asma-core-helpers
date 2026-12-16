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

const { __inspectOverlayBackForTests__, finishOverlayBackInstall, installOverlayBackPopstateListener, OVERLAY_BACK_MARKER_KEY } =
    await import('./overlayBack.ts')
const place = await import('./place.ts')
const { createUrlFilter, isListFilterParam, parseDateMs, parseNumberArray, stripListFilterParams } = await import(
    './urlFilter.ts'
)

interface TestWindow extends Window {
    __ASMA__SHELL__?: { auth_bindings?: { getMetadata: () => { user_id?: string; customer_id?: string } } }
}

function makeEnv(url = 'https://dev.adopus.no/customers') {
    const dom = new JSDOM('', { url, pretendToBeVisual: true })
    const win = dom.window as unknown as TestWindow
    win.__ASMA__SHELL__ = { auth_bindings: { getMetadata: () => ({ user_id: 'u1', customer_id: 'c1' }) } }
    const overlayAdapter = installOverlayBackPopstateListener(win)
    const freshEntry = place.mintHistoryKey(win)
    const history = place.createShellBrowserHistory(win as Window & typeof globalThis)
    finishOverlayBackInstall(win, history)
    const store = place.installPlaceStore(win, history, freshEntry)
    return { dom, win, history, store, overlayAdapter }
}

describe('urlFilter helpers (ASMA-9190)', () => {
    const cleanups: Array<() => void> = []

    after(() => {
        cleanups.forEach((fn) => fn())
        const defaultPlace = (globalDom.window as unknown as { __ASMA__SHELL__?: { place?: import('./place.ts').PlaceStore } })
            .__ASMA__SHELL__?.place
        if (defaultPlace) place.__disposePlaceStoreForTests__(defaultPlace)
    })

    it('detects and strips only dotted list-filter params', () => {
        assert.equal(isListFilterParam('dir.cust'), true)
        assert.equal(isListFilterParam('filter.10-20'), true)
        assert.equal(isListFilterParam('selected_ticket_id'), false)
        assert.equal(isListFilterParam('group_id'), false)

        assert.equal(
            stripListFilterParams('?dir.cust=status%3Dopen&group_id=12&art.inbox=unread%3Dtrue'),
            '?group_id=12',
        )
        assert.equal(stripListFilterParams('?dir.cust=status%3Dopen'), '')
        const unchanged = '?group_id=12&tab=details'
        assert.equal(stripListFilterParams(unchanged), unchanged)
    })

    it('encodes only non-default, non-person values, clears non-empty array defaults, and blocks prototype keys', () => {
        const env = makeEnv(
            'https://dev.adopus.no/customers?dir.cust=status%3Dactive%26managerId%3Dm1%26onlyMine%3DtoString%26roles%3D2%26roles%3Dbad&other=1#sec',
        )
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))

        const filter = createUrlFilter({
            param: 'dir.cust',
            defaults: {
                status: 'all' as 'all' | 'active' | 'archived',
                onlyMine: false,
                managerId: '',
                roles: [1] as number[],
                fromDate: null as number | null,
            },
            notInUrl: ['managerId'],
            parsers: {
                roles: parseNumberArray,
                fromDate: parseDateMs,
            },
            isValidField: (key, value) => (key === 'status' ? ['all', 'active', 'archived'].includes(String(value)) : true),
            history: env.history,
            placeStore: env.store,
            window: env.win,
        })

        // Prototype key `toString` must be ignored rather than coerced truthily.
        const decoded = filter.read()
        assert.deepEqual(decoded, {
            status: 'active',
            onlyMine: false,
            managerId: '',
            roles: [2],
            fromDate: null,
        })

        filter.scrub()
        const scrubbedParams = new URLSearchParams(env.history.location.search)
        assert.equal(scrubbedParams.get('other'), '1')
        assert.equal(env.history.location.hash, '#sec')
        assert.equal(scrubbedParams.get('dir.cust'), 'status=active&roles=2')

        // Clearing a non-empty array default to [] must round-trip as [] instead of reverting to [1].
        filter.write({ ...decoded, managerId: 'person-secret', roles: [] })
        const cleared = filter.read()
        assert.deepEqual(cleared.roles, [])
        assert.equal(cleared.managerId, '')

        filter.write({
            status: 'all',
            onlyMine: false,
            managerId: 'person-secret',
            roles: [1],
            fromDate: null,
        })
        assert.equal(new URLSearchParams(env.history.location.search).has('dir.cust'), false)
        assert.equal(env.history.location.hash, '#sec')
    })

    it('preserves hash and active overlay-back marker across history.replace filter writes', () => {
        const env = makeEnv('https://dev.adopus.no/customers#anchor')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))

        env.overlayAdapter.enabled = true
        const internal = __inspectOverlayBackForTests__(env.win)
        if (internal) internal.lastGestureAt = Date.now()
        const unregister = env.overlayAdapter.register(() => undefined)
        const stateWithMarker = env.win.history.state as Record<string, unknown>
        assert.ok(OVERLAY_BACK_MARKER_KEY in stateWithMarker)

        const filter = createUrlFilter({
            param: 'dir.cust',
            defaults: { activeOnly: false },
            history: env.history,
            placeStore: env.store,
            window: env.win,
        })

        filter.write({ activeOnly: true })
        assert.equal(env.history.location.pathname, '/customers')
        assert.equal(env.history.location.hash, '#anchor')
        assert.equal(filter.read().activeOnly, true)
        assert.ok(
            OVERLAY_BACK_MARKER_KEY in (env.win.history.state as Record<string, unknown>),
            'overlay guard marker must stay on the history entry after filter write',
        )
        assert.equal(filter.shouldResetOnFresh('/other'), false, 'overlay entry must suppress fresh reset')
        unregister()
    })

    it('strips carried params only on first fresh PUSH, preserving user filters on Back and explicit links', async () => {
        const env = makeEnv('https://dev.adopus.no/home')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))

        const filter = createUrlFilter({
            param: 'cal.tasks',
            defaults: { tab: 'todo' },
            history: env.history,
            placeStore: env.store,
            window: env.win,
        })

        // 1. Explicit filtered link from /home (no cal.tasks on /home) survives.
        env.history.push('/tasks?cal.tasks=tab%3Dcompleted')
        assert.equal(filter.resetIfCarriedOnMount(), false)
        assert.equal(filter.read().tab, 'completed')

        // 2. Carried leftover from /tasks onto /calendar (PUSH, same param value) is stripped once.
        env.history.push('/calendar?cal.tasks=tab%3Dcompleted')
        assert.equal(filter.resetIfCarriedOnMount(), true)
        assert.equal(new URLSearchParams(env.history.location.search).has('cal.tasks'), false)

        // 3. User re-selects tab=completed on /calendar, navigates to detail, then returns via POP (Back).
        // Even though `cameFrom` still mentions `/tasks?cal.tasks=tab=completed`, Back (POP) must NOT strip it!
        filter.write({ tab: 'completed' })
        env.history.push('/calendar/item/42')
        // Wait for jsdom's async popstate rather than a fixed sleep, which flakes under a loaded parallel run.
        await new Promise<void>((resolve) => {
            const unlisten = env.history.listen(({ action }) => {
                if (action !== 'POP') return
                unlisten()
                resolve()
            })
            env.history.back()
        })
        assert.equal(filter.resetIfCarriedOnMount(), false)
        assert.equal(filter.read().tab, 'completed')
    })

    it('treats same-pathname detail pushes as non-fresh for URL filter reset', () => {
        const env = makeEnv('https://dev.adopus.no/chat')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))

        const filter = createUrlFilter({
            param: 'chat.list',
            defaults: { unreadOnly: false },
            history: env.history,
            placeStore: env.store,
            window: env.win,
        })

        filter.write({ unreadOnly: true })
        env.history.push('/chat?chat.list=unreadOnly%3Dtrue&selected_ticket_id=99')
        assert.equal(filter.shouldResetOnFresh('/chat'), false)
        assert.equal(filter.read().unreadOnly, true)

        env.history.push('/tasks')
        assert.equal(filter.shouldResetOnFresh('/chat'), true)
    })

    it('validates whole-snapshot cross-field invariants via isValid without rejecting individual fields', () => {
        const env = makeEnv('https://dev.adopus.no/tasks?cal.tasks=fromDate%3D2000%26toDate%3D3000')
        cleanups.push(() => place.__disposePlaceStoreForTests__(env.store))

        const filter = createUrlFilter({
            param: 'cal.tasks',
            defaults: { fromDate: 100, toDate: 200 },
            isValid: (snap) => snap.fromDate <= snap.toDate,
            history: env.history,
            placeStore: env.store,
            window: env.win,
        })

        // Individual `fromDate: 2000` exceeds default `toDate: 200`, yet merged `{ fromDate: 2000, toDate: 3000 }` is valid.
        assert.deepEqual(filter.read(), { fromDate: 2000, toDate: 3000 })

        // Invalid whole-snapshot range (`fromDate > toDate`) falls back to defaults.
        assert.deepEqual(filter.decode('fromDate=5000&toDate=1000'), { fromDate: 100, toDate: 200 })
    })
})
