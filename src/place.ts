import { Action, createBrowserHistory, type History, type To } from 'history'

import { registerCallbackOnSrvAuthEvents } from './helpers/generateSrvAuthBindings.js'
import { realWindow } from './helpers/getSubdomain.js'
import { readSignedInIds } from './helpers/readSignedInIds.js'

/** Back brings a page back as the user left it (ASMA-8971, pattern RESTORE-1..7). */
export const PLACE_VERSION = 1 as const

export type PlaceEvent = 'restore' | 'fresh'

export interface PlaceStore {
    v: typeof PLACE_VERSION
    /**
     * What `area` saved on the current history entry, only when the user came back to it (back, forward or a
     * reload). A new visit gets `undefined` and opens fresh. Reading never consumes, so a remount reads it again.
     */
    read<T = unknown>(area: string): T | undefined
    /**
     * Saves `value` for `area` on the current history entry. Call it from the event that changes the place
     * (scroll, search, expand), never from an unmount or a timer: by then the entry may be a newer one.
     * Kept in this tab's `sessionStorage` for the signed-in user only. Never pass form input or selections.
     */
    write(area: string, value: unknown): void
    /** True when the current entry was pushed from a URL `match` accepts. False when that is unknown. */
    cameFrom(match: (previous: URL) => boolean): boolean
    /** Forgets the current entry's place and tells mounted pages to reset (RESTORE-2). */
    reset(): void
    /** `restore` after back/forward lands on an entry; `fresh` after a push or `reset()`. */
    listen(listener: (event: PlaceEvent) => void): () => void
}

interface PlaceRecord {
    owner: string
    at: number
    from?: string
    fromKey?: string
    areas: Record<string, unknown>
}

const RECORD_PREFIX = 'place:'
const TAB_KEY = 'place-tab'
const CLOSED_KEY = 'place-closed'
// ponytail: a fixed LRU cap; each record is a few hundred bytes, so 50 stays far below the sessionStorage quota.
const MAX_RECORDS = 50
const FLUSH_DELAY_MS = 250
const CHANNEL_NAME = 'asma-place'
const CLEAR_MESSAGE = 'clear'

const newKey = (): string => `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`

const hrefOf = (win: Window): string => `${win.location.pathname}${win.location.search}${win.location.hash}`

function keyOf(win: Window): string | undefined {
    const key = (win.history.state as { key?: unknown } | null)?.key
    return typeof key === 'string' && key !== 'default' ? key : undefined
}

function isRecord(value: unknown): value is PlaceRecord {
    const record = value as PlaceRecord | null
    return (
        typeof record?.owner === 'string' &&
        typeof record.at === 'number' &&
        typeof record.areas === 'object' &&
        record.areas !== null
    )
}

function sessionStorageOf(win: Window): Storage | undefined {
    try {
        return win.sessionStorage
    } catch {
        return undefined
    }
}

/**
 * history@5 gives every entry without state the key `default` (a tab's first entry, a document load, the
 * return from a login redirect), so those entries would share one place. Must run before
 * `createBrowserHistory()`, which keeps the key. Returns `true` when this entry is new and so opens fresh.
 */
export function mintHistoryKey(win: Window): boolean {
    if (keyOf(win)) return false

    try {
        win.history.replaceState({ ...(win.history.state as object | null), key: newKey() }, '', win.location.href)
    } catch {
        /* fail open: this entry keeps no place */
    }

    return true
}

const disposers = new WeakMap<PlaceStore, () => void>()

/** Installs the one place store of this window. Run after `finishOverlayBackInstall()`, from `getHistory()`. */
export function installPlaceStore(win: Window, history: History, freshEntry: boolean): PlaceStore {
    const storage = sessionStorageOf(win)
    const records = new Map<string, PlaceRecord>()
    const dirty = new Set<string>()
    const listeners = new Set<(event: PlaceEvent) => void>()
    let memoryOnly = !storage
    let closed = false
    let restorable = !freshEntry
    let currentKey = keyOf(win)
    let currentHref = hrefOf(win)
    let pendingFrom: string | undefined
    let flushTimer: ReturnType<typeof setTimeout> | undefined

    const storedRecordKeys = (): string[] => {
        try {
            return Object.keys(storage ?? {}).filter((key) => key.startsWith(RECORD_PREFIX))
        } catch {
            return []
        }
    }

    const removeStored = (keys: string[]): void => {
        try {
            keys.forEach((key) => storage?.removeItem(key))
        } catch {
            /* nothing more to clear */
        }
    }

    const getStored = (key: string): string | null => {
        try {
            return storage?.getItem(key) ?? null
        } catch {
            return null
        }
    }

    const setStored = (key: string, value: string | null): void => {
        try {
            if (value === null) storage?.removeItem(key)
            else storage?.setItem(key, value)
        } catch {
            /* best effort */
        }
    }

    // A duplicated tab copies sessionStorage, but RESTORE-7 gives a new tab the filters only. A tab marks itself
    // closed on pagehide, so a copy taken while the original is still open is recognised (as is a tab that died
    // without pagehide) and starts without places.
    const previousTab = getStored(TAB_KEY)
    const copiedTab = !!previousTab && getStored(CLOSED_KEY) !== previousTab
    const tabId = previousTab && !copiedTab ? previousTab : newKey()
    if (copiedTab) {
        removeStored(storedRecordKeys())
        restorable = false
    }
    setStored(TAB_KEY, tabId)
    setStored(CLOSED_KEY, null)

    const loaded: [string, PlaceRecord][] = []
    for (const storedKey of storedRecordKeys()) {
        try {
            const value: unknown = JSON.parse(getStored(storedKey) ?? 'null')
            if (isRecord(value)) loaded.push([storedKey.slice(RECORD_PREFIX.length), value])
            else removeStored([storedKey])
        } catch {
            removeStored([storedKey])
        }
    }
    loaded.sort(([, a], [, b]) => a.at - b.at).forEach(([key, record]) => records.set(key, record))

    const owner = (): string | undefined => {
        const ids = readSignedInIds(win)
        return ids && `${ids.userId}|${ids.customerId}`
    }

    const flush = (): void => {
        clearTimeout(flushTimer)
        flushTimer = undefined
        for (const key of dirty) {
            const record = records.get(key)
            // In memory-only mode an older stored copy would come back after a reload, so it goes too.
            if (!record || memoryOnly) {
                removeStored([RECORD_PREFIX + key])
                continue
            }
            try {
                storage?.setItem(RECORD_PREFIX + key, JSON.stringify(record))
            } catch {
                // Quota or serialisation: drop the stale copy and keep places in memory from now on.
                removeStored([RECORD_PREFIX + key])
                memoryOnly = true
            }
        }
        dirty.clear()
    }

    const persist = (key: string): void => {
        dirty.add(key)
        flushTimer ??= setTimeout(flush, FLUSH_DELAY_MS)
    }

    const drop = (key: string): void => {
        records.delete(key)
        persist(key)
    }

    const keep = (key: string, record: PlaceRecord): void => {
        records.delete(key)
        records.set(key, record)
        persist(key)
        while (records.size > MAX_RECORDS) {
            const oldest = records.keys().next().value
            if (oldest === undefined) break
            drop(oldest)
        }
    }

    const recordFor = (key: string | undefined): PlaceRecord | undefined => {
        const record = key ? records.get(key) : undefined
        const signedIn = owner()
        // Unknown user (auth still loading): keep the record, just do not hand it out.
        if (!key || !record || !signedIn) return undefined
        if (record.owner !== signedIn) {
            drop(key)
            return undefined
        }
        return record
    }

    const clearAll = (): void => {
        clearTimeout(flushTimer)
        flushTimer = undefined
        dirty.clear()
        records.clear()
        removeStored(storedRecordKeys())
    }

    const emit = (event: PlaceEvent): void => {
        for (const listener of [...listeners]) {
            try {
                listener(event)
            } catch (error) {
                console.error('[place] a listener failed', error)
            }
        }
    }

    const migrate = (oldKey: string | undefined, newKeyValue: string | undefined): void => {
        if (!oldKey || !newKeyValue || oldKey === newKeyValue) return
        const record = records.get(oldKey)
        if (record) {
            drop(oldKey)
            keep(newKeyValue, record)
        }
        for (const [key, child] of records) {
            if (child.fromKey !== oldKey) continue
            child.fromKey = newKeyValue
            child.from = currentHref
            persist(key)
        }
    }

    const push = history.push.bind(history)
    history.push = (to: To, state?: unknown) => {
        pendingFrom = hrefOf(win)
        push(to, state)
    }

    history.listen(({ action }) => {
        if (action === Action.Pop) mintHistoryKey(win)

        const previousKey = currentKey
        const previousHref = currentHref
        const from = pendingFrom ?? previousHref
        pendingFrom = undefined
        currentKey = keyOf(win)
        currentHref = hrefOf(win)

        if (action === Action.Replace) {
            migrate(previousKey, currentKey)
            return
        }

        if (action === Action.Push) {
            restorable = false
            const signedIn = owner()
            if (currentKey && signedIn && !closed) {
                keep(currentKey, { owner: signedIn, at: Date.now(), from, fromKey: previousKey, areas: {} })
            }
            emit('fresh')
            return
        }

        restorable = true
        const returnedTo = currentKey && records.get(currentKey)
        if (currentKey && returnedTo) {
            returnedTo.at = Date.now()
            keep(currentKey, returnedTo)
        }
        emit('restore')
    })

    const close = (): void => {
        closed = true
        clearAll()
    }
    const logout = registerCallbackOnSrvAuthEvents('logout_event', () => {
        close()
        channel?.postMessage(CLEAR_MESSAGE)
    })
    const signIn = registerCallbackOnSrvAuthEvents('jwt_changed', (jwt) => {
        const signedIn = owner()
        // Only a sign-in reopens: a jwt change without a jwt (another tab signed out) still sees the old user.
        if (!jwt || !signedIn) return
        closed = false
        for (const [key, record] of records) if (record.owner !== signedIn) drop(key)
    })

    const Channel = (win as Partial<Window & typeof globalThis>).BroadcastChannel
    let channel: BroadcastChannel | undefined
    try {
        channel = Channel ? new Channel(CHANNEL_NAME) : undefined
        channel?.addEventListener('message', (event) => {
            // The auth bus is per tab, so this tab still holds the signed-out user until its own auth notices.
            if (event.data === CLEAR_MESSAGE) close()
        })
    } catch {
        channel = undefined
    }

    const onPageHide = (): void => {
        flush()
        setStored(CLOSED_KEY, tabId)
    }
    const onPageShow = (event: Event): void => {
        if ((event as PageTransitionEvent).persisted) setStored(CLOSED_KEY, null)
    }
    win.addEventListener('pagehide', onPageHide)
    win.addEventListener('pageshow', onPageShow)

    const store: PlaceStore = {
        v: PLACE_VERSION,
        read: <T>(area: string) => {
            if (closed || !restorable) return undefined
            return recordFor(currentKey)?.areas[area] as T | undefined
        },
        write: (area, value) => {
            const signedIn = owner()
            if (closed || !currentKey || !signedIn) return
            const record = recordFor(currentKey) ?? { owner: signedIn, at: 0, areas: {} }
            record.areas[area] = value
            record.at = Date.now()
            keep(currentKey, record)
        },
        cameFrom: (match) => {
            const from = recordFor(currentKey)?.from
            if (!from) return false
            try {
                return match(new URL(from, win.location.origin))
            } catch {
                return false
            }
        },
        reset: () => {
            const record = recordFor(currentKey)
            if (currentKey && record) {
                record.areas = {}
                persist(currentKey)
            }
            emit('fresh')
        },
        listen: (listener) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
        },
    }

    disposers.set(store, () => {
        clearTimeout(flushTimer)
        logout.unregister()
        signIn.unregister()
        channel?.close()
        win.removeEventListener('pagehide', onPageHide)
        win.removeEventListener('pageshow', onPageShow)
    })

    return store
}

/** The shell's place store, or `undefined` under a shell that predates it: then nothing is restored. */
export function getPlaceStore(): PlaceStore | undefined {
    const place = realWindow.__ASMA__SHELL__?.place
    return place?.v === PLACE_VERSION ? place : undefined
}

export type RestoreScrollResult = 'reached' | 'clamped' | 'missing' | 'cancelled'

const activeRestores = new WeakMap<Element, () => void>()

/**
 * Scrolls `scroller` to `getTop()` as soon as its content is tall enough, so the top is never shown first: it
 * checks again whenever one of the scroller's children resizes or anything inside it is added or removed. `getTop` returns `undefined` while it cannot tell
 * yet (an anchor row not rendered). Stops when reached, on user input, or after `timeoutMs`; then it leaves the
 * closest position (`clamped`), or does nothing when `getTop` never answered (`missing`). A second call for the
 * same scroller cancels the first. Returns a function that cancels.
 */
export function restoreScroll(
    scroller: HTMLElement,
    getTop: () => number | undefined,
    options: { timeoutMs?: number; onDone?: (result: RestoreScrollResult) => void } = {},
): () => void {
    activeRestores.get(scroller)?.()

    const win = scroller.ownerDocument.defaultView
    const inputEvents = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const
    let done = false

    const finish = (result: RestoreScrollResult): void => {
        if (done) return
        done = true
        observer?.disconnect()
        added?.disconnect()
        clearTimeout(timer)
        inputEvents.forEach((type) => win?.removeEventListener(type, cancel, true))
        if (activeRestores.get(scroller) === cancel) activeRestores.delete(scroller)
        options.onDone?.(result)
    }

    const cancel = (): void => finish('cancelled')

    const attempt = (final: boolean): void => {
        // A scroller that left the document has no layout to scroll and never will again.
        if (!scroller.isConnected) return finish('cancelled')
        let top: number | undefined
        try {
            top = getTop()
        } catch (error) {
            console.error('[place] getTop failed', error)
            return finish('cancelled')
        }
        if (top === undefined || !Number.isFinite(top)) {
            if (final) finish('missing')
            return
        }
        const wanted = Math.max(top, 0)
        const max = Math.max(scroller.scrollHeight - scroller.clientHeight, 0)
        if (max < wanted && !final) return
        scroller.scrollTop = Math.min(wanted, max)
        finish(max < wanted ? 'clamped' : 'reached')
    }

    const observer = win?.ResizeObserver ? new win.ResizeObserver(() => attempt(false)) : undefined
    // Rows rendered after the call (paging, a list that mounts late) are children the resize observer never saw.
    // Content grown deeper down (a micro-app inside a child of fixed height) resizes no child, so any subtree change
    // is a reason to look again.
    const added = win?.MutationObserver
        ? new win.MutationObserver((mutations) => {
              mutations.forEach(
                  ({ addedNodes, target }) =>
                      target === scroller &&
                      addedNodes.forEach((node) => node instanceof win.Element && observer?.observe(node)),
              )
              attempt(false)
          })
        : undefined
    const timer = setTimeout(() => attempt(true), options.timeoutMs ?? 3000)
    inputEvents.forEach((type) => win?.addEventListener(type, cancel, { capture: true, passive: true }))
    Array.from(scroller.children).forEach((child) => observer?.observe(child))
    // ponytail: growth without a DOM change (an image that loads late) still waits for the timeout.
    added?.observe(scroller, { childList: true, subtree: true })
    activeRestores.set(scroller, cancel)
    attempt(false)

    return cancel
}

/** Test-only: removes the store's listeners and channel so a test process can exit. */
export function __disposePlaceStoreForTests__(store: PlaceStore): void {
    disposers.get(store)?.()
}

const MAX_OWN_SINGLE_SPA_KEYS = 32

/**
 * Creates the shared `history@5` instance while shielding its internal `popstate` listener from `single-spa`'s
 * synthetic `PopStateEvent({ singleSpa: true, singleSpaTrigger: 'pushState' | 'replaceState' })` echoes triggered by our
 * own `history.push`/`history.replace` calls. Otherwise `history@5` turns every `replace`/`push` that changes the URL
 * into a spurious `Action.Pop` (emitting `'restore'` before `Action.Replace`/`Action.Push` even runs).
 */
export function createShellBrowserHistory(win: Window): History {
    let mutationDepth = 0
    const ownKeys: string[] = []
    const hadOwnAdd = Object.prototype.hasOwnProperty.call(win, 'addEventListener')
    const prevAdd = win.addEventListener
    const rawAdd = prevAdd.bind(win)
    let history!: History

    const rememberKey = (): void => {
        const key = keyOf(win)
        if (!key || ownKeys.includes(key)) return
        ownKeys.push(key)
        if (ownKeys.length > MAX_OWN_SINGLE_SPA_KEYS) ownKeys.shift()
    }

    const isOwnSingleSpaEcho = (event: Event): boolean => {
        const { singleSpa, singleSpaTrigger, state } = event as Event & {
            singleSpa?: boolean
            singleSpaTrigger?: string
            state?: { key?: unknown } | null
        }
        if (!singleSpa) return false
        if (mutationDepth > 0) return true
        const trigger = singleSpaTrigger === 'pushState' || singleSpaTrigger === 'replaceState'
        return trigger && typeof state?.key === 'string' && ownKeys.includes(state.key)
    }

    win.addEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions,
    ) {
        if (type === 'popstate' && listener) {
            const wrapped: EventListener = (event) => {
                if (isOwnSingleSpaEcho(event)) return
                if (typeof listener === 'function') listener.call(win, event)
                else listener.handleEvent(event)
            }
            return rawAdd(type, wrapped, options)
        }
        return rawAdd(type, listener as EventListenerOrEventListenerObject, options)
    } as typeof win.addEventListener

    try {
        history = createBrowserHistory({ window: win })
    } finally {
        if (hadOwnAdd) win.addEventListener = prevAdd
        else delete (win as { addEventListener?: unknown }).addEventListener
    }

    history.listen(({ action }) => {
        if (action === Action.Push || action === Action.Replace) rememberKey()
    })

    const push = history.push.bind(history)
    const replace = history.replace.bind(history)
    history.push = (to: To, state?: unknown) => {
        mutationDepth += 1
        try {
            push(to, state)
            rememberKey()
        } finally {
            mutationDepth -= 1
        }
    }
    history.replace = (to: To, state?: unknown) => {
        mutationDepth += 1
        try {
            replace(to, state)
            rememberKey()
        } finally {
            mutationDepth -= 1
        }
    }

    return history
}
