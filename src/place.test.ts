import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'

import { createBrowserHistory, type History } from 'history'
import { JSDOM } from 'jsdom'

import { __inspectOverlayBackForTests__, finishOverlayBackInstall, installOverlayBackPopstateListener } from './overlayBack.ts'

// The auth event bus reads `window` at import time, so a jsdom window is installed as the global first and the
// modules are imported dynamically afterwards, like `tableSettingsKey.test.ts` does. Every test still gets its
// own window (= its own tab), wired exactly like `getHistory()` wires the shell's.
const globalDom = new JSDOM('', { url: 'https://dev.adopus.no/', pretendToBeVisual: true })
const GLOBAL_NAMES = ['window', 'document', 'localStorage', 'location'] as const

const USER = { user_id: 'user-1', customer_id: 'tenant-1' }

let place: typeof import('./place.ts')
let authBindings: typeof import('./helpers/generateSrvAuthBindings.ts')

type Metadata = { user_id?: string; customer_id?: string } | undefined
type TestWindow = Window & {
    __ASMA__SHELL__?: { auth_bindings?: { getMetadata: () => Metadata } }
}

interface Tab {
    win: TestWindow
    history: History
    store: import('./place.ts').PlaceStore
    events: string[]
    signIn: (metadata: Metadata) => void
}

const openTabs: Tab[] = []
const overlayAdapters = new WeakMap<Window, ReturnType<typeof installOverlayBackPopstateListener>>()

function createWindow(url: string): TestWindow {
    return new JSDOM('', { url, pretendToBeVisual: true }).window as unknown as TestWindow
}

/** Mirrors `getHistory()`: overlay listener, key minting, history, overlay wrap, place store. */
function install(win: TestWindow, metadata: Metadata = USER): Tab {
    let current = metadata
    win.__ASMA__SHELL__ = { auth_bindings: { getMetadata: () => current } }
    overlayAdapters.set(win, installOverlayBackPopstateListener(win))
    const freshEntry = place.mintHistoryKey(win)
    const history = place.createShellBrowserHistory(win as Window & typeof globalThis)
    finishOverlayBackInstall(win, history)
    const store = place.installPlaceStore(win, history, freshEntry)
    const events: string[] = []
    store.listen((event) => events.push(event))
    const tab = { win, history, store, events, signIn: (next: Metadata) => (current = next) }
    openTabs.push(tab)
    return tab
}

const openTab = (url = 'https://dev.adopus.no/home', metadata?: Metadata) => install(createWindow(url), metadata)

/** A reload or a cross-document Back: same history entry and same tab storage, new document. */
function reload(tab: Tab, url = tab.win.location.href): Tab {
    tab.win.dispatchEvent(new tab.win.Event('pagehide'))
    return reopenWithStorageOf(tab, url)
}

/** A duplicated tab copies the history entry and sessionStorage while the original stays open. */
function duplicate(tab: Tab): Tab {
    return reopenWithStorageOf(tab, tab.win.location.href)
}

function reopenWithStorageOf(tab: Tab, url: string): Tab {
    const win = createWindow(url)
    for (const key of Object.keys(tab.win.sessionStorage)) {
        win.sessionStorage.setItem(key, tab.win.sessionStorage.getItem(key) ?? '')
    }
    win.history.replaceState(tab.win.history.state, '', url)
    return install(win)
}

const storedPlaceKeys = (win: Window) => Object.keys(win.sessionStorage).filter((key) => key.startsWith('place:'))

async function waitUntil(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now()
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) throw new Error('waitUntil: timed out')
        await new Promise((resolve) => setTimeout(resolve, 0))
    }
}

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function back(tab: Tab): Promise<void> {
    const href = tab.win.location.href
    tab.win.history.back()
    await waitUntil(() => tab.win.location.href !== href)
}

async function forward(tab: Tab): Promise<void> {
    const href = tab.win.location.href
    tab.win.history.forward()
    await waitUntil(() => tab.win.location.href !== href)
}

const flush = () => settle(300)

before(async () => {
    const globals = globalThis as Record<string, unknown>
    for (const name of GLOBAL_NAMES) {
        Object.defineProperty(globals, name, {
            value: (globalDom.window as unknown as Record<string, unknown>)[name],
            configurable: true,
            writable: true,
        })
    }
    place = await import('./place.ts')
    authBindings = await import('./helpers/generateSrvAuthBindings.ts')
})

afterEach(() => {
    for (const tab of openTabs.splice(0)) place.__disposePlaceStoreForTests__(tab.store)
})

after(() => {
    const globals = globalThis as Record<string, unknown>
    for (const name of GLOBAL_NAMES) delete globals[name]
    globalDom.window.close()
})

describe('history keys', () => {
    it('gives a stateless entry its own key and keeps an existing one', () => {
        const win = createWindow('https://dev.adopus.no/home')
        assert.equal(place.mintHistoryKey(win), true)
        const key = (win.history.state as { key: string }).key
        assert.ok(key && key !== 'default')

        assert.equal(place.mintHistoryKey(win), false)
        assert.equal((win.history.state as { key: string }).key, key)

        const history = createBrowserHistory({ window: win as Window & typeof globalThis })
        assert.equal(history.location.key, key)
    })

    it('gives an in-page #anchor entry its own key, so it does not share one place with others', async () => {
        const tab = openTab('https://dev.adopus.no/help')
        tab.win.location.hash = 'section'
        await settle()
        tab.history.push('/elsewhere')
        await back(tab)
        const key = (tab.win.history.state as { key?: string }).key
        assert.ok(key && key !== 'default')
    })
})

describe('back and forward', () => {
    it('brings the list back with its tab after a tab switch (replace), a push and Back', async () => {
        const tab = openTab()
        tab.history.push('/messages?tab=inbox')
        tab.store.write('messages', { tab: 'inbox', scroll: 120 })

        tab.history.replace('/messages?tab=outbox-new')
        tab.store.write('messages', { tab: 'outbox-new', scroll: 640 })
        assert.equal(tab.win.history.length, 2, 'a tab switch adds no Back step')

        tab.history.push('/messages/9')
        assert.equal(tab.store.read('messages'), undefined, 'the opened page starts fresh')
        assert.equal(tab.events.at(-1), 'fresh')

        await back(tab)
        assert.equal(tab.win.location.search, '?tab=outbox-new')
        assert.deepEqual(tab.store.read('messages'), { tab: 'outbox-new', scroll: 640 })
        assert.equal(tab.events.at(-1), 'restore')

        await back(tab)
        assert.equal(tab.win.location.pathname, '/home')
        assert.equal(tab.store.read('messages'), undefined)

        await forward(tab)
        assert.deepEqual(tab.store.read('messages'), { tab: 'outbox-new', scroll: 640 })
    })

    it('opens a new visit to the same page fresh', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        await back(tab)
        tab.history.push('/messages')
        assert.equal(tab.store.read('messages'), undefined)
    })

    it('restores after a reload, and only after the place was left from that entry', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        assert.equal(tab.store.read('messages'), undefined, 'not while the user is still on the visit that wrote it')

        const reloaded = reload(tab)
        assert.deepEqual(reloaded.store.read('messages'), { scroll: 640 })
    })

    it('starts a fresh document entry (typed URL, login return) fresh', () => {
        const tab = openTab('https://dev.adopus.no/messages')
        tab.store.write('messages', { scroll: 640 })
        assert.equal(tab.store.read('messages'), undefined)
    })

    it('does not restore when Back only closes an open overlay', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        tab.history.push('/messages/9')
        await back(tab)
        const restores = tab.events.filter((event) => event === 'restore').length

        const overlay = __inspectOverlayBackForTests__(tab.win)
        assert.ok(overlay)
        overlay.lastGestureAt = Math.max(Date.now(), overlay.lastPopstateAt + 1)

        const overlayBack = overlayAdapters.get(tab.win)
        assert.ok(overlayBack)
        overlayBack.enabled = true
        let closed = 0
        const unregister = overlayBack.register(() => {
            closed += 1
            unregister()
        })
        tab.win.history.back()
        await waitUntil(() => closed === 1)
        await settle()

        assert.equal(tab.win.location.pathname, '/messages')
        assert.equal(tab.events.filter((event) => event === 'restore').length, restores)
    })

    it('keeps the real source entry when an armed overlay defers a push', async () => {
        const tab = openTab()
        const homeKey = (tab.win.history.state as { key: string }).key
        tab.history.push('/messages?tab=flagged')
        const listKey = (tab.win.history.state as { key: string }).key
        tab.store.write('messages', { tab: 'flagged', scroll: 640 })

        const overlay = __inspectOverlayBackForTests__(tab.win)
        assert.ok(overlay)
        overlay.lastGestureAt = Math.max(Date.now(), overlay.lastPopstateAt + 1)

        const overlayBack = overlayAdapters.get(tab.win)
        assert.ok(overlayBack)
        overlayBack.enabled = true
        let closeCalls = 0
        const unregister: () => void = overlayBack.register(() => {
            closeCalls += 1
            unregister()
        })

        tab.history.push('/messages/9')
        assert.equal(tab.win.location.pathname, '/messages', 'the overlay defers the route push')
        await waitUntil(() => tab.win.location.pathname === '/messages/9')
        await flush()

        const itemKey = (tab.win.history.state as { key: string }).key
        const listRecord = JSON.parse(tab.win.sessionStorage.getItem(`place:${listKey}`) ?? 'null') as {
            owner: string
            at: number
            from?: string
            fromKey?: string
            areas: Record<string, unknown>
        }
        const itemRecord = JSON.parse(tab.win.sessionStorage.getItem(`place:${itemKey}`) ?? 'null') as {
            owner: string
            at: number
            from?: string
            fromKey?: string
            areas: Record<string, unknown>
        }

        assert.equal(closeCalls, 1)
        assert.equal(listRecord.from, '/home')
        assert.equal(listRecord.fromKey, homeKey)
        assert.deepEqual(listRecord.areas, { messages: { tab: 'flagged', scroll: 640 } })
        assert.equal(itemRecord.from, '/messages?tab=flagged')
        assert.equal(itemRecord.fromKey, listKey)
        assert.deepEqual(itemRecord.areas, {})
        assert.deepEqual(storedPlaceKeys(tab.win).sort(), [`place:${itemKey}`, `place:${listKey}`].sort())
    })

    it('restores every entry through Back twice and Forward twice after tab replacements', async () => {
        const tab = openTab()
        const homePlace = { scroll: 24, state: { section: 'home' } }
        const listPlace = { tab: 'flagged', scroll: 640, state: { filter: 'active' } }
        const itemPlace = { scroll: 88, state: { expanded: true } }
        tab.store.write('home', homePlace)

        tab.history.push('/messages')
        tab.store.write('messages', { tab: 'inbox', scroll: 120, state: { filter: 'active' } })
        tab.history.replace('/messages?tab=unread')
        tab.store.write('messages', { tab: 'unread', scroll: 320, state: { filter: 'active' } })
        tab.history.replace('/messages?tab=flagged')
        tab.store.write('messages', listPlace)
        tab.history.push('/messages/9')
        tab.store.write('item', itemPlace)

        await back(tab)
        assert.equal(tab.win.location.href, 'https://dev.adopus.no/messages?tab=flagged')
        assert.deepEqual(tab.store.read('messages'), listPlace)

        await back(tab)
        assert.equal(tab.win.location.href, 'https://dev.adopus.no/home')
        assert.deepEqual(tab.store.read('home'), homePlace)

        await forward(tab)
        assert.equal(tab.win.location.href, 'https://dev.adopus.no/messages?tab=flagged')
        assert.deepEqual(tab.store.read('messages'), listPlace)

        await forward(tab)
        assert.equal(tab.win.location.href, 'https://dev.adopus.no/messages/9')
        assert.deepEqual(tab.store.read('item'), itemPlace)
    })

    it('reset() forgets the place and tells the page to start fresh', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        tab.history.push('/messages/9')
        await back(tab)
        tab.store.reset()
        assert.equal(tab.events.at(-1), 'fresh')
        assert.equal(tab.store.read('messages'), undefined)
    })
})

describe('cameFrom (header ←)', () => {
    it('is true right after opening a page from the list', () => {
        const tab = openTab()
        tab.history.push('/customers?status=active')
        tab.history.push('/customers/7')
        assert.equal(tab.store.cameFrom((url) => url.pathname === '/customers'), true)
    })

    it('is false on a deep link', () => {
        const tab = openTab('https://dev.adopus.no/customers/7')
        assert.equal(tab.store.cameFrom(() => true), false)
    })

    it('tells a detail param apart on the same pathname', () => {
        const tab = openTab()
        tab.history.push('/customers?employee=1')
        tab.history.push('/customers?employee=2')
        assert.equal(tab.store.cameFrom((url) => !url.searchParams.has('employee')), false)
    })

    it('follows a section tab switch (replace) made before opening the item', () => {
        const tab = openTab()
        tab.history.push('/messages/inbox')
        tab.history.replace('/messages/outbox-new')
        tab.history.push('/messages/item/7')
        assert.equal(tab.store.cameFrom((url) => url.pathname === '/messages/outbox-new'), true)
    })

    it('sees a filter changed on the list after coming back to it', async () => {
        const tab = openTab()
        tab.history.push('/customers')
        tab.history.push('/customers/7')
        await back(tab)
        tab.history.replace('/customers?status=active')
        await forward(tab)
        assert.equal(tab.store.cameFrom((url) => url.searchParams.get('status') === 'active'), true)
    })
})

describe('privacy', () => {
    it('clears every place on sign-out, also a write not yet saved, and keeps nothing until the next sign-in', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        await flush()
        tab.history.push('/messages/9')
        tab.store.write('detail', { scroll: 10 })

        authBindings.dispatchSrvAuthEvents('logout_event', {})
        await flush()
        assert.deepEqual(storedPlaceKeys(tab.win), [])

        tab.store.write('detail', { scroll: 20 })
        await back(tab)
        assert.equal(tab.store.read('messages'), undefined)
        await flush()
        assert.deepEqual(storedPlaceKeys(tab.win), [])

        authBindings.dispatchSrvAuthEvents('jwt_changed', { jwt: 'next' } as never)
        tab.store.write('messages', { scroll: 1 })
        await flush()
        assert.equal(storedPlaceKeys(tab.win).length, 1)
    })

    it('clears when another tab signs out', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        ;(win as unknown as { BroadcastChannel: typeof BroadcastChannel }).BroadcastChannel = BroadcastChannel
        const tab = install(win)
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        await flush()

        const otherTab = new BroadcastChannel('asma-place')
        otherTab.postMessage('clear')
        await waitUntil(() => storedPlaceKeys(tab.win).length === 0)
        otherTab.close()

        tab.store.write('messages', { scroll: 700 })
        await flush()
        assert.deepEqual(storedPlaceKeys(tab.win), [], 'this tab still sees the old user, but keeps nothing for them')
    })

    it('stays closed when its own auth reports the sign-out of another tab before it drops the metadata, and reopens for the next sign-in', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        ;(win as unknown as { BroadcastChannel: typeof BroadcastChannel }).BroadcastChannel = BroadcastChannel
        const tab = install(win)
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        await flush()

        const otherTab = new BroadcastChannel('asma-place')
        otherTab.postMessage('clear')
        await waitUntil(() => storedPlaceKeys(tab.win).length === 0)
        otherTab.close()

        authBindings.dispatchSrvAuthEvents('jwt_changed', undefined)
        tab.store.write('messages', { scroll: 700 })
        await flush()
        assert.deepEqual(storedPlaceKeys(tab.win), [], 'jwt_changed without a jwt is no sign-in')

        tab.signIn({ user_id: 'user-2', customer_id: 'tenant-1' })
        authBindings.dispatchSrvAuthEvents('jwt_changed', { jwt: 'next' } as never)
        tab.store.write('messages', { scroll: 1 })
        await flush()
        assert.equal(storedPlaceKeys(tab.win).length, 1, 'the next sign-in reopens the store')
    })

    it('does not hand one user’s place to another, and keeps it while the user is unknown', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        tab.history.push('/messages/9')
        await back(tab)

        tab.signIn(undefined)
        assert.equal(tab.store.read('messages'), undefined)
        tab.signIn(USER)
        assert.deepEqual(tab.store.read('messages'), { scroll: 640 })

        tab.signIn({ user_id: 'user-2', customer_id: 'tenant-1' })
        assert.equal(tab.store.read('messages'), undefined)
        tab.signIn(USER)
        assert.equal(tab.store.read('messages'), undefined, 'the other user’s read dropped it')
    })

    it('starts a duplicated tab without places', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        await flush()

        const copy = duplicate(tab)
        assert.equal(copy.store.read('messages'), undefined)
        assert.deepEqual(storedPlaceKeys(copy.win), [])
    })

    it('treats a tab back from the back/forward cache as open again, so a later copy of it starts empty', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        tab.win.dispatchEvent(new tab.win.Event('pagehide'))
        const restored = new tab.win.Event('pageshow')
        Object.defineProperty(restored, 'persisted', { value: true })
        tab.win.dispatchEvent(restored)

        assert.equal(duplicate(tab).store.read('messages'), undefined)
    })

    it('drops another user’s places when someone signs in', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        await flush()
        tab.signIn({ user_id: 'user-2', customer_id: 'tenant-1' })
        authBindings.dispatchSrvAuthEvents('jwt_changed', { jwt: 'next' } as never)
        await flush()
        assert.deepEqual(storedPlaceKeys(tab.win), [])
    })
})

describe('storage', () => {
    it('keeps the list the user keeps returning to, past the record cap', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 640 })
        for (let visit = 0; visit < 60; visit += 1) {
            tab.history.push(`/messages/${visit}`)
            tab.store.write('detail', { scroll: visit })
            await back(tab)
        }
        await flush()
        assert.deepEqual(tab.store.read('messages'), { scroll: 640 })
        assert.ok(storedPlaceKeys(tab.win).length <= 50)
    })

    it('falls back to memory when the storage is full', async () => {
        const tab = openTab()
        tab.history.push('/messages')
        tab.store.write('messages', { scroll: 120 })
        await flush()
        tab.history.push('/messages/9')

        const storageProto = Object.getPrototypeOf(tab.win.sessionStorage) as Storage
        const setItem = storageProto.setItem
        storageProto.setItem = function (key: string, value: string) {
            if (key.startsWith('place:')) throw new tab.win.DOMException('full', 'QuotaExceededError')
            setItem.call(this, key, value)
        }
        try {
            tab.store.write('detail', { scroll: 10 })
            await back(tab)
            tab.store.write('messages', { scroll: 640 })
            await flush()
            assert.deepEqual(storedPlaceKeys(tab.win), [], 'no older copy is left to come back after a reload')
            tab.history.push('/messages/10')
            await back(tab)
            assert.deepEqual(tab.store.read('messages'), { scroll: 640 })
        } finally {
            storageProto.setItem = setItem
        }
    })

    it('ignores a broken stored record', () => {
        const win = createWindow('https://dev.adopus.no/home')
        place.mintHistoryKey(win)
        const key = (win.history.state as { key: string }).key
        win.sessionStorage.setItem(`place:${key}`, '{not json')
        win.sessionStorage.setItem('place-tab', 'tab-1')
        win.sessionStorage.setItem('place-closed', 'tab-1')
        const tab = install(win)
        assert.equal(tab.store.read('messages'), undefined)
        assert.deepEqual(storedPlaceKeys(win), [])
    })
})

describe('restoreScroll', () => {
    function scroller(win: Window) {
        const element = win.document.createElement('div')
        element.appendChild(win.document.createElement('div'))
        let height = 0
        Object.defineProperty(element, 'scrollHeight', { get: () => height, configurable: true })
        Object.defineProperty(element, 'clientHeight', { get: () => 500 })
        win.document.body.appendChild(element)
        const resizes = new Set<() => void>()
        const liveMutationObservers = new Set<object>()
        const RealMutationObserver = win.MutationObserver
        ;(win as unknown as { MutationObserver: unknown }).MutationObserver = class extends RealMutationObserver {
            constructor(callback: MutationCallback) {
                super(callback)
                liveMutationObservers.add(this)
            }
            disconnect() {
                liveMutationObservers.delete(this)
                super.disconnect()
            }
        }
        const inputListeners = new Set<string>()
        const inputTypes = ['wheel', 'touchstart', 'keydown', 'pointerdown']
        const addEventListener = win.addEventListener.bind(win)
        const removeEventListener = win.removeEventListener.bind(win)
        win.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
            if (inputTypes.includes(type)) inputListeners.add(type)
            addEventListener(type, listener, options as AddEventListenerOptions)
        }) as typeof win.addEventListener
        win.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: unknown) => {
            if (inputTypes.includes(type)) inputListeners.delete(type)
            removeEventListener(type, listener, options as EventListenerOptions)
        }) as typeof win.removeEventListener
        ;(win as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
            constructor(private readonly callback: () => void) {}
            observe() {
                resizes.add(this.callback)
            }
            disconnect() {
                resizes.delete(this.callback)
            }
        }
        return {
            element,
            grow: (next: number) => {
                height = next
                resizes.forEach((callback) => callback())
            },
            /** Everything `restoreScroll` attaches that must be gone once it is done. */
            leaks: () => ({
                inputListeners: [...inputListeners].sort(),
                resizeObservers: resizes.size,
                mutationObservers: liveMutationObservers.size,
            }),
        }
    }

    const NO_LEAKS = { inputListeners: [], resizeObservers: 0, mutationObservers: 0 }
    const ARMED = { inputListeners: ['keydown', 'pointerdown', 'touchstart', 'wheel'], resizeObservers: 1, mutationObservers: 1 }

    function silenceConsoleError(): { calls: unknown[][]; restore: () => void } {
        const original = console.error
        const calls: unknown[][] = []
        console.error = (...args: unknown[]) => void calls.push(args)
        return { calls, restore: () => (console.error = original) }
    }

    it('waits until the content is tall enough, then scrolls once', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow } = scroller(win)
        let result: string | undefined
        place.restoreScroll(element, () => 1200, { onDone: (done) => (result = done) })
        assert.equal(element.scrollTop, 0)
        grow(1000)
        assert.equal(result, undefined)
        grow(2000)
        assert.equal(element.scrollTop, 1200)
        assert.equal(result, 'reached')
    })

    it('notices rows added after it started', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element } = scroller(win)
        let height = 0
        Object.defineProperty(element, 'scrollHeight', { get: () => height })
        let result: string | undefined
        place.restoreScroll(element, () => 1200, { onDone: (done) => (result = done) })
        height = 2000
        element.appendChild(win.document.createElement('div'))
        await waitUntil(() => result !== undefined)
        assert.equal(result, 'reached')
        assert.equal(element.scrollTop, 1200)
    })

    it('notices content added deeper than a child of fixed height', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element } = scroller(win)
        let height = 0
        Object.defineProperty(element, 'scrollHeight', { get: () => height })
        let result: string | undefined
        place.restoreScroll(element, () => 1200, { timeoutMs: 5000, onDone: (done) => (result = done) })
        height = 2000
        element.firstElementChild?.appendChild(win.document.createElement('div'))
        await waitUntil(() => result !== undefined)
        assert.equal(result, 'reached')
        assert.equal(element.scrollTop, 1200)
    })

    it('stops when the user scrolls first', () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow } = scroller(win)
        let result: string | undefined
        place.restoreScroll(element, () => 1200, { onDone: (done) => (result = done) })
        win.dispatchEvent(new win.Event('wheel'))
        grow(2000)
        assert.equal(result, 'cancelled')
        assert.equal(element.scrollTop, 0)
    })

    it('goes as far as it can at the timeout, or nowhere when the anchor never appears', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow } = scroller(win)
        grow(900)
        let clamped: string | undefined
        place.restoreScroll(element, () => 1200, { timeoutMs: 10, onDone: (done) => (clamped = done) })
        await waitUntil(() => clamped !== undefined)
        assert.equal(clamped, 'clamped')
        assert.equal(element.scrollTop, 400)

        let missing: string | undefined
        place.restoreScroll(element, () => undefined, { timeoutMs: 10, onDone: (done) => (missing = done) })
        await waitUntil(() => missing !== undefined)
        assert.equal(missing, 'missing')
    })

    it('lets a newer restore of the same area win', () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow } = scroller(win)
        const results: string[] = []
        place.restoreScroll(element, () => 1200, { onDone: (done) => results.push(`first:${done}`) })
        place.restoreScroll(element, () => 300, { onDone: (done) => results.push(`second:${done}`) })
        grow(2000)
        assert.deepEqual(results, ['first:cancelled', 'second:reached'])
        assert.equal(element.scrollTop, 300)
    })

    it('cancels and tears everything down when getTop throws on the first attempt', () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow, leaks } = scroller(win)
        const errors = silenceConsoleError()
        const results: string[] = []
        let calls = 0
        try {
            const cancel = place.restoreScroll(
                element,
                () => {
                    calls++
                    throw new Error('boom')
                },
                { onDone: (done) => results.push(done) },
            )
            assert.equal(typeof cancel, 'function')
            assert.deepEqual(results, ['cancelled'])
            assert.deepEqual(leaks(), NO_LEAKS)
            grow(2000)
            win.dispatchEvent(new win.Event('wheel'))
            cancel()
            assert.equal(calls, 1)
            assert.deepEqual(results, ['cancelled'])
            assert.equal(errors.calls.length, 1)
        } finally {
            errors.restore()
        }
        const results2: string[] = []
        place.restoreScroll(element, () => 300, { onDone: (done) => results2.push(done) })
        grow(2000)
        assert.deepEqual(results2, ['reached'])
    })

    it('cancels and tears everything down when getTop throws later, on a resize or at the timeout', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow, leaks } = scroller(win)
        const errors = silenceConsoleError()
        try {
            const onResize: string[] = []
            let throwNow = false
            place.restoreScroll(
                element,
                () => {
                    if (throwNow) throw new Error('boom on resize')
                    return 1200
                },
                { onDone: (done) => onResize.push(done) },
            )
            assert.deepEqual(leaks(), ARMED)
            throwNow = true
            grow(2000)
            assert.deepEqual(onResize, ['cancelled'])
            assert.deepEqual(leaks(), NO_LEAKS)
            grow(3000)
            assert.deepEqual(onResize, ['cancelled'])

            const onTimeout: string[] = []
            let throwAtTimeout = false
            place.restoreScroll(
                element,
                () => {
                    if (throwAtTimeout) throw new Error('boom at timeout')
                    return undefined
                },
                { timeoutMs: 10, onDone: (done) => onTimeout.push(done) },
            )
            throwAtTimeout = true
            await waitUntil(() => onTimeout.length > 0)
            await settle()
            assert.deepEqual(onTimeout, ['cancelled'])
            assert.deepEqual(leaks(), NO_LEAKS)
            assert.equal(errors.calls.length, 2)
        } finally {
            errors.restore()
        }
    })

    it('cancels at once for a scroller that is already detached', () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow, leaks } = scroller(win)
        element.remove()
        const results: string[] = []
        let calls = 0
        place.restoreScroll(
            element,
            () => {
                calls++
                return 100
            },
            { onDone: (done) => results.push(done) },
        )
        grow(2000)
        assert.deepEqual(results, ['cancelled'])
        assert.equal(calls, 0)
        assert.equal(element.scrollTop, 0)
        assert.deepEqual(leaks(), NO_LEAKS)
    })

    it('cancels when the scroller is removed mid-restore, on a resize or at the timeout', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow, leaks } = scroller(win)
        const onResize: string[] = []
        place.restoreScroll(element, () => 1200, { onDone: (done) => onResize.push(done) })
        grow(1000)
        assert.deepEqual(onResize, [])
        assert.deepEqual(leaks(), ARMED)
        element.remove()
        grow(2000)
        assert.deepEqual(onResize, ['cancelled'])
        assert.equal(element.scrollTop, 0)
        assert.deepEqual(leaks(), NO_LEAKS)

        win.document.body.appendChild(element)
        grow(900)
        const onTimeout: string[] = []
        place.restoreScroll(element, () => 1200, { timeoutMs: 10, onDone: (done) => onTimeout.push(done) })
        element.remove()
        await waitUntil(() => onTimeout.length > 0)
        assert.deepEqual(onTimeout, ['cancelled'])
        assert.equal(element.scrollTop, 0)
        assert.deepEqual(leaks(), NO_LEAKS)
    })

    it('treats a non-finite top as not answered: no jump to 0, no false reached', async () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow } = scroller(win)
        grow(2000)
        element.scrollTop = 300
        const results: string[] = []
        place.restoreScroll(element, () => Number.NaN, { timeoutMs: 10, onDone: (done) => results.push(done) })
        grow(3000)
        assert.deepEqual(results, [])
        assert.equal(element.scrollTop, 300)
        await waitUntil(() => results.length > 0)
        assert.deepEqual(results, ['missing'])
        assert.equal(element.scrollTop, 300)

        const infinite: string[] = []
        place.restoreScroll(element, () => Number.POSITIVE_INFINITY, { timeoutMs: 10, onDone: (done) => infinite.push(done) })
        await waitUntil(() => infinite.length > 0)
        assert.deepEqual(infinite, ['missing'])
        assert.equal(element.scrollTop, 300)
    })

    it('clamps a negative top to 0', () => {
        const win = createWindow('https://dev.adopus.no/home')
        const { element, grow } = scroller(win)
        grow(2000)
        element.scrollTop = 300
        let result: string | undefined
        place.restoreScroll(element, () => -50, { onDone: (done) => (result = done) })
        assert.equal(result, 'reached')
        assert.equal(element.scrollTop, 0)
    })

    it('ignores single-spa synthetic pushState/replaceState popstates on own history calls (sync & async order)', async () => {
        const installSingleSpaPatch = (win: TestWindow, asyncCapture = false) => {
            const captured: EventListener[] = []
            const rawAdd = win.addEventListener.bind(win)
            if (asyncCapture) {
                win.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject) => {
                    if (type === 'popstate' && typeof fn === 'function') captured.push(fn)
                    else rawAdd(type, fn)
                }) as typeof win.addEventListener
            }
            const patch = (method: 'pushState' | 'replaceState') => {
                const orig = win.history[method].bind(win.history)
                win.history[method] = (data, unused, url) => {
                    const before = win.location.href
                    orig(data, unused, url)
                    if (before !== win.location.href) {
                        const evt = new win.PopStateEvent('popstate', { state: win.history.state }) as PopStateEvent & {
                            singleSpa?: boolean
                            singleSpaTrigger?: string
                        }
                        evt.singleSpa = true
                        evt.singleSpaTrigger = method
                        if (asyncCapture) queueMicrotask(() => captured.forEach((fn) => fn(evt)))
                        else win.dispatchEvent(evt)
                    }
                }
            }
            patch('pushState')
            patch('replaceState')
        }

        // Order A (shell order): history installed before single-spa wraps history.pushState/replaceState (sync popstate).
        const syncWin = createWindow('https://dev.adopus.no/my-participants/groups')
        const syncTab = install(syncWin)
        installSingleSpaPatch(syncWin, false)
        const syncActions: string[] = []
        syncTab.history.listen(({ action }) => syncActions.push(action))

        syncTab.store.write('groups', { expanded: ['5-110'] })
        syncTab.history.replace('/my-participants/groups?filter.5=selectedPnrTypes=REAL')
        assert.deepEqual(syncActions, ['REPLACE'])
        assert.deepEqual(syncTab.events, [])

        syncTab.history.push('/patient-profile?activity_id=1')
        assert.deepEqual(syncActions, ['REPLACE', 'PUSH'])
        assert.deepEqual(syncTab.events, ['fresh'])

        syncTab.history.back()
        await waitUntil(() => syncTab.events.includes('restore'))
        assert.deepEqual(syncTab.store.read('groups'), { expanded: ['5-110'] })

        // Order B: single-spa captures addEventListener before history is installed (async popstate).
        const asyncWin = createWindow('https://dev.adopus.no/my-participants/groups')
        installSingleSpaPatch(asyncWin, true)
        const asyncTab = install(asyncWin)
        const asyncActions: string[] = []
        asyncTab.history.listen(({ action }) => asyncActions.push(action))

        asyncTab.store.write('groups', { expanded: ['5-110'] })
        asyncTab.history.replace('/my-participants/groups?filter.5=selectedPnrTypes=REAL')
        asyncTab.history.replace('/my-participants/groups?filter.5=selectedPnrTypes=DNUMBER')
        await settle(10)
        assert.deepEqual(asyncActions, ['REPLACE', 'REPLACE'])
        assert.deepEqual(asyncTab.events, [])

        asyncTab.history.push('/patient-profile?activity_id=2')
        await settle(10)
        assert.deepEqual(asyncActions, ['REPLACE', 'REPLACE', 'PUSH'])
        assert.deepEqual(asyncTab.events, ['fresh'])

        // External raw window.history.pushState outside history@5 still reaches history@5 in both orders.
        syncWin.history.pushState({ key: 'foreign-1', idx: 9 }, '', '/foreign-route')
        assert.equal(syncTab.history.location.pathname, '/foreign-route')
        assert.equal(syncActions.at(-1), 'POP')
    })
})
