import { Action, type History } from 'history'

import { history as defaultHistory } from './g-definitions.js'
import { realWindow } from './helpers/getSubdomain.js'
import { OVERLAY_BACK_MARKER_KEY } from './overlayBack.js'
import { getPlaceStore, type PlaceStore } from './place.js'

/** Every RESTORE-7 list filter query param uses `<app>.<list>` (or pilot `filter.<groupId>`). */
export const isListFilterParam = (name: string): boolean => name.includes('.')

/**
 * Strips all dotted list-filter query params while keeping unrelated route/detail params (`group_id`,
 * `selected_ticket_id`, `report_id`, `tab`, etc.). Returns the exact input string when nothing changed.
 */
export function stripListFilterParams(search: string): string {
    if (!search) return search
    const params = new URLSearchParams(search)
    let changed = false
    for (const key of [...params.keys()]) {
        if (isListFilterParam(key)) {
            params.delete(key)
            changed = true
        }
    }
    if (!changed) return search
    const next = params.toString()
    return next ? `?${next}` : ''
}

/** True when the active browser history entry carries the `ASMA-8476` overlay guard marker. */
export function isOverlayHistoryEntry(win: Window | undefined = realWindow): boolean {
    try {
        const state = win?.history?.state as Record<string, unknown> | null | undefined
        return Boolean(state && OVERLAY_BACK_MARKER_KEY in state)
    } catch {
        return false
    }
}

/** Parses an epoch-millisecond timestamp string for nullable date filters. */
export function parseDateMs(values: readonly string[]): number | undefined {
    const first = values[0] ?? ''
    if (!/^-?\d+$/.test(first)) return undefined
    const ms = Number(first)
    return Number.isFinite(new Date(ms).getTime()) ? ms : undefined
}

/** Parses finite numbers from repeated URL query values, returning `undefined` when none are valid. */
export function parseNumberArray(values: readonly string[]): number[] | undefined {
    if (values.length === 1 && values[0] === '') return []
    const numbers = values
        .filter((value) => value.trim() !== '')
        .map(Number)
        .filter(Number.isFinite)
    return numbers.length > 0 ? numbers : undefined
}

type HistoryAdapter = Pick<History, 'action' | 'location' | 'replace'>

/** Replaces `history.location.search` via `history.replace`, preserving pathname, hash, and `history.location.state`. */
export function replaceUrlSearch(params: URLSearchParams, targetHistory: HistoryAdapter = defaultHistory): void {
    const { hash, pathname, state } = targetHistory.location
    const search = params.toString()
    targetHistory.replace({ hash, pathname, search: search ? `?${search}` : '' }, state)
}

function sameValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true
    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, index) => sameValue(item, b[index]))
    }
    return false
}

function parseDefaultValue(defaultVal: unknown, rawValues: readonly string[]): unknown {
    const first = rawValues[0] ?? ''

    if (Array.isArray(defaultVal)) {
        // An explicit empty sentinel (`key=`) encodes an empty user selection overriding a non-empty default array.
        return rawValues.length === 1 && first === '' ? [] : [...rawValues]
    }
    if (typeof defaultVal === 'boolean') {
        if (first === 'true') return true
        if (first === 'false') return false
        return undefined
    }
    if (typeof defaultVal === 'number') {
        if (first.trim() === '') return undefined
        const parsed = Number(first)
        return Number.isFinite(parsed) ? parsed : undefined
    }
    return first
}

export interface UrlFilterOptions<T extends Record<string, unknown>> {
    /** Dotted query parameter name, e.g. `dir.cust`, `art.inbox`, `cal.tasks`. */
    param: string
    /** Default snapshot values. Keys listed here define the URL-serialized filter surface. */
    defaults: T
    /** Keys excluded from URL encoding/decoding (person-naming filters, search text, option labels). */
    notInUrl?: readonly (keyof T)[]
    /** Optional per-key value parser when default type inference is insufficient (e.g. `number[]`, nullable date ms). */
    parsers?: Partial<{ [K in keyof T]: (rawValues: readonly string[]) => T[K] | undefined }>
    /** Optional whole-snapshot validator (e.g. MST `Model.is(...)` or cross-field invariant check). */
    isValid?: (snapshot: T) => boolean
    /** Optional per-field validator so one invalid param in a pasted link resets only that field. */
    isValidField?: <K extends keyof T>(key: K, value: T[K]) => boolean
    /** Optional legacy param names read when `param` is absent and cleared on next write/reset. */
    legacyParams?: readonly string[]
    history?: HistoryAdapter
    placeStore?: Pick<PlaceStore, 'cameFrom'>
    window?: Window
}

export interface UrlFilter<T extends Record<string, unknown>> {
    readonly param: string
    encode(snapshot: Partial<T> | T): string
    decode(encoded: string | null): T
    read(): T
    write(snapshot: Partial<T> | T): void
    reset(): void
    scrub(): void
    /** Strips `param` on a fresh PUSH mount only when `cameFrom` proves a prior route carried that identical param value. */
    resetIfCarriedOnMount(): boolean
    /** True on `placeStore.listen('fresh')` when pathname changed and the active entry is not an overlay guard. */
    shouldResetOnFresh(previousPathname: string): boolean
}

export function createUrlFilter<T extends Record<string, unknown>>(options: UrlFilterOptions<T>): UrlFilter<T> {
    const {
        param,
        defaults,
        notInUrl = [],
        parsers = {},
        isValid,
        isValidField,
        legacyParams = [],
        history: targetHistory = defaultHistory,
        placeStore,
        window: targetWindow,
    } = options

    const excluded = new Set<keyof T>(notInUrl)
    const keys = (Object.keys(defaults) as (keyof T)[]).filter((key) => !excluded.has(key))
    const settledKeys = new Set<string>()
    const markSettledKey = (key: string | undefined): void => {
        if (!key) return
        settledKeys.add(key)
        if (settledKeys.size > 64) {
            const oldest = settledKeys.values().next().value
            if (oldest !== undefined) settledKeys.delete(oldest)
        }
    }

    const encode = (snapshot: Partial<T> | T): string => {
        const params = new URLSearchParams()
        for (const key of keys) {
            if (!(key in snapshot)) continue
            const value = snapshot[key]
            if (value === undefined || sameValue(value, defaults[key])) continue

            const keyName = String(key)
            if (Array.isArray(value)) {
                if (value.length === 0) params.set(keyName, '')
                else value.forEach((item) => params.append(keyName, item instanceof Date ? String(item.getTime()) : String(item)))
            } else {
                params.set(keyName, value instanceof Date ? String(value.getTime()) : String(value))
            }
        }
        return params.toString()
    }

    const decode = (encoded: string | null): T => {
        const params = new URLSearchParams(encoded ?? '')
        const decoded: Partial<T> = {}

        for (const key of keys) {
            const keyName = String(key)
            if (!params.has(keyName)) continue

            const customParser = (parsers as Partial<Record<keyof T, (raw: readonly string[]) => T[keyof T] | undefined>>)[
                key
            ]
            const parsed = customParser ? customParser(params.getAll(keyName)) : parseDefaultValue(defaults[key], params.getAll(keyName))
            if (parsed === undefined) continue
            const typedParsed = parsed as T[keyof T]
            if (isValidField && !isValidField(key, typedParsed)) continue

            decoded[key] = typedParsed
        }

        const merged = { ...defaults, ...decoded }
        return !isValid || isValid(merged) ? merged : { ...defaults }
    }

    const read = (): T => {
        const params = new URLSearchParams(targetHistory.location.search)
        let encoded = params.get(param)
        if (encoded === null) {
            for (const legacy of legacyParams) {
                const candidate = params.get(legacy)
                if (candidate !== null) {
                    encoded = candidate
                    break
                }
            }
        }
        return decode(encoded)
    }

    const write = (snapshot: Partial<T> | T): void => {
        markSettledKey(targetHistory.location.key)

        const params = new URLSearchParams(targetHistory.location.search)
        const encoded = encode(snapshot)
        const hasLegacy = legacyParams.some((legacy) => legacy !== param && params.has(legacy))
        const existingValues = params.getAll(param)
        const targetValues = encoded ? [encoded] : []

        if (!hasLegacy && sameValue(existingValues, targetValues)) return

        if (encoded) params.set(param, encoded)
        else params.delete(param)
        for (const legacy of legacyParams) {
            if (legacy !== param) params.delete(legacy)
        }

        replaceUrlSearch(params, targetHistory)
    }

    const reset = (): void => {
        const params = new URLSearchParams(targetHistory.location.search)
        let changed = false
        if (params.has(param)) {
            params.delete(param)
            changed = true
        }
        for (const legacy of legacyParams) {
            if (params.has(legacy)) {
                params.delete(legacy)
                changed = true
            }
        }
        if (changed) replaceUrlSearch(params, targetHistory)
    }

    const scrub = (): void => {
        const params = new URLSearchParams(targetHistory.location.search)
        if (!params.has(param)) return
        const rewritten = encode(decode(params.get(param)))
        if (sameValue(params.getAll(param), rewritten ? [rewritten] : [])) return
        if (rewritten) params.set(param, rewritten)
        else params.delete(param)
        replaceUrlSearch(params, targetHistory)
    }

    const resetIfCarriedOnMount = (): boolean => {
        const entryKey = targetHistory.location.key
        if (entryKey) {
            if (settledKeys.has(entryKey)) return false
            markSettledKey(entryKey)
        }
        if (targetHistory.action !== Action.Push) return false

        const currentPathname = targetHistory.location.pathname
        const params = new URLSearchParams(targetHistory.location.search)
        const currentValue = params.get(param)
        if (currentValue === null) return false

        const store = placeStore ?? getPlaceStore()
        const carried = store?.cameFrom(
            (previous) => previous.pathname !== currentPathname && previous.searchParams.get(param) === currentValue,
        )
        if (!carried) return false

        reset()
        return true
    }

    const shouldResetOnFresh = (previousPathname: string): boolean => {
        const win = targetWindow ?? realWindow
        return targetHistory.location.pathname !== previousPathname && !isOverlayHistoryEntry(win)
    }

    return {
        param,
        encode,
        decode,
        read,
        write,
        reset,
        scrub,
        resetIfCarriedOnMount,
        shouldResetOnFresh,
    }
}
