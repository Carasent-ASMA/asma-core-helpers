import { Action, type History } from 'history'

import { history as defaultHistory } from './g-definitions.js'
import { realWindow } from './helpers/getSubdomain.js'
import {
    getSavedFilterStorageKey,
    readSavedFilterEnvelope,
    type SavedFilterKeyOptions,
    settingsStorage,
    writeSavedFilterEnvelope,
} from './helpers/settingsStorage.js'
import { readSignedInIds } from './helpers/readSignedInIds.js'
import { sanitizeTableSettingsContext } from './helpers/tableSettingsKey.js'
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
type FilterPlaceStore = Pick<PlaceStore, 'cameFrom'> & Partial<Pick<PlaceStore, 'read' | 'write'>>

// Filters recorded on a visit that is still open. `placeStore.read()` hides a record until the user comes back to
// its entry, so a list that remounts during the same visit (even with a new filter instance) reads it from here.
const visitRecords = new Map<string, string>()
const MAX_VISIT_RECORDS = 128

function rememberVisit(key: string | undefined, encoded: string | undefined): void {
    if (!key) return
    visitRecords.delete(key)
    if (encoded === undefined) return
    visitRecords.set(key, encoded)
    if (visitRecords.size > MAX_VISIT_RECORDS) {
        const oldest = visitRecords.keys().next().value
        if (oldest !== undefined) visitRecords.delete(oldest)
    }
}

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

interface FilterCodecOptions<T extends Record<string, unknown>> {
    /** Default snapshot values. Keys listed here define the serialized filter surface. */
    defaults: T
    /** Keys excluded from encoding/decoding (person-naming filters, search text, option labels). */
    notInUrl?: readonly (keyof T)[]
    /** Optional per-key value parser when default type inference is insufficient (e.g. `number[]`, nullable date ms). */
    parsers?: Partial<{ [K in keyof T]: (rawValues: readonly string[]) => T[K] | undefined }>
    /** Optional whole-snapshot validator (e.g. MST `Model.is(...)` or cross-field invariant check). */
    isValid?: (snapshot: T) => boolean
    /** Optional per-field validator so one invalid param in a pasted link or saved value resets only that field. */
    isValidField?: <K extends keyof T>(key: K, value: T[K]) => boolean
}

function createFilterCodec<T extends Record<string, unknown>>(options: FilterCodecOptions<T>) {
    const { defaults, notInUrl = [], parsers = {}, isValid, isValidField } = options
    const excluded = new Set<keyof T>(notInUrl)
    const keys = (Object.keys(defaults) as (keyof T)[]).filter((key) => !excluded.has(key))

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

    return { encode, decode }
}

export interface UrlFilterOptions<T extends Record<string, unknown>> extends FilterCodecOptions<T> {
    /** Dotted query parameter name, e.g. `dir.cust`, `art.inbox`, `cal.tasks`. */
    param: string
    /**
     * Opt-in per-user, per-tenant saved filter persistence (ASMA-9441, KEEP-1..8).
     * When set, `read()` resolves `URL param -> entry placeStore -> saved localStorage -> defaults`,
     * `save()` persists to `localStorage`, and `forget()` clears both URL and `localStorage`.
     */
    saved?: SavedFilterKeyOptions
    /** Optional legacy param names read when `param` is absent and cleared on next write/reset. */
    legacyParams?: readonly string[]
    history?: HistoryAdapter
    placeStore?: FilterPlaceStore
    window?: Window
}

export interface UrlFilter<T extends Record<string, unknown>> {
    readonly param: string
    encode(snapshot: Partial<T> | T): string
    decode(encoded: string | null): T
    /** True when the current URL carries `param` or any `legacyParams` (check before `scrub()` for KEEP-5 links). */
    hasUrlParam(): boolean
    read(): T
    /** Updates URL + current history entry's place record only. Never writes `localStorage`. */
    write(snapshot: Partial<T> | T): void
    /** Calls `write(snapshot)` and persists to `localStorage` when `saved` is configured. Call only on user changes. */
    save(snapshot: Partial<T> | T): void
    /** Resets URL params, records default on the current history entry, and deletes saved `localStorage` filters (Nullstill). */
    forget(): void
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
        saved,
        legacyParams = [],
        history: targetHistory = defaultHistory,
        placeStore,
        window: targetWindow,
    } = options

    const { encode, decode } = createFilterCodec(options)
    const entryArea = saved ? `url-filter:${saved.id}:${sanitizeTableSettingsContext(saved.context)}` : undefined

    const settledKeys = new Set<string>()
    const markSettledKey = (key: string | undefined): void => {
        if (!key) return
        settledKeys.add(key)
        if (settledKeys.size > 64) {
            const oldest = settledKeys.values().next().value
            if (oldest !== undefined) settledKeys.delete(oldest)
        }
    }
    // Keyed by the URL param it stands in for, so lists sharing a param share an explicit-default link, as with the URL.
    const visitKey = (): string | undefined => {
        const entryKey = targetHistory.location.key
        const win = resolveWindow()
        const ids = win && readSignedInIds(win)
        return saved && entryKey && ids ? `url-param:${param}|${entryKey}|${ids.userId}|${ids.customerId}` : undefined
    }

    const resolveWindow = (): Window | undefined => targetWindow ?? realWindow
    const resolvePlaceStore = (): FilterPlaceStore | undefined => placeStore ?? getPlaceStore()

    const readUrlEncoded = (params: URLSearchParams): string | null => {
        const direct = params.get(param)
        if (direct !== null) return direct
        for (const legacy of legacyParams) {
            const candidate = params.get(legacy)
            if (candidate !== null) return candidate
        }
        return null
    }

    const hasUrlParam = (): boolean => readUrlEncoded(new URLSearchParams(targetHistory.location.search)) !== null

    const recordEntry = (encoded: string): void => {
        if (!entryArea) return
        resolvePlaceStore()?.write?.(entryArea, encoded)
    }

    // Only an all-default visit needs remembering: a non-default one is in the URL. Keeps KEEP-5 explicit defaults.
    const recordEmptyEntry = (encoded: string): void => rememberVisit(visitKey(), encoded ? undefined : '')

    const read = (): T => {
        const params = new URLSearchParams(targetHistory.location.search)
        const urlEncoded = readUrlEncoded(params)
        if (urlEncoded !== null) return decode(urlEncoded)

        if (saved && entryArea) {
            const currentVisit = visitKey()
            if (currentVisit && visitRecords.get(currentVisit) === '') return decode(null)

            const entrySaved = resolvePlaceStore()?.read?.<unknown>(entryArea)
            if (typeof entrySaved === 'string') return decode(entrySaved)

            const storageKey = getSavedFilterStorageKey(saved, resolveWindow())
            if (storageKey) {
                const stored = readSavedFilterEnvelope(storageKey, resolveWindow())
                if (stored !== undefined) return decode(stored)
            }
        }

        return decode(null)
    }

    const write = (snapshot: Partial<T> | T): void => {
        markSettledKey(targetHistory.location.key)

        const params = new URLSearchParams(targetHistory.location.search)
        const encoded = encode(snapshot)

        const hasLegacy = legacyParams.some((legacy) => legacy !== param && params.has(legacy))
        const existingValues = params.getAll(param)
        const targetValues = encoded ? [encoded] : []

        if (hasLegacy || !sameValue(existingValues, targetValues)) {
            if (encoded) params.set(param, encoded)
            else params.delete(param)
            for (const legacy of legacyParams) {
                if (legacy !== param) params.delete(legacy)
            }

            replaceUrlSearch(params, targetHistory)
        }

        recordEmptyEntry(encoded)
        recordEntry(encoded)
    }

    const save = (snapshot: Partial<T> | T): void => {
        write(snapshot)
        if (!saved) return
        const win = resolveWindow()
        const storageKey = getSavedFilterStorageKey(saved, win)
        if (!storageKey) return
        writeSavedFilterEnvelope(storageKey, encode(snapshot), win)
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

    const forget = (): void => {
        reset()
        recordEmptyEntry('')
        recordEntry('')
        if (!saved) return
        const win = resolveWindow()
        const storageKey = getSavedFilterStorageKey(saved, win)
        if (!storageKey) return
        settingsStorage.remove(storageKey, win)
    }

    const scrub = (): void => {
        const params = new URLSearchParams(targetHistory.location.search)
        const urlEncoded = readUrlEncoded(params)
        if (urlEncoded === null) return
        const rewritten = encode(decode(urlEncoded))
        const hasLegacy = legacyParams.some((legacy) => legacy !== param && params.has(legacy))
        if (hasLegacy || !sameValue(params.getAll(param), rewritten ? [rewritten] : [])) {
            if (rewritten) params.set(param, rewritten)
            else params.delete(param)
            for (const legacy of legacyParams) {
                if (legacy !== param) params.delete(legacy)
            }
            replaceUrlSearch(params, targetHistory)
        }
        // Preserve explicit-default / sanitized-invalid URL intent on the final entry key (KEEP-5).
        if (saved && rewritten === '') {
            recordEmptyEntry('')
            recordEntry('')
        }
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

        const store = resolvePlaceStore()
        const carried = store?.cameFrom(
            (previous) => previous.pathname !== currentPathname && previous.searchParams.get(param) === currentValue,
        )
        if (!carried) return false

        reset()
        return true
    }

    const shouldResetOnFresh = (previousPathname: string): boolean => {
        const win = resolveWindow()
        return targetHistory.location.pathname !== previousPathname && !isOverlayHistoryEntry(win)
    }

    return {
        param,
        encode,
        decode,
        hasUrlParam,
        read,
        write,
        save,
        forget,
        reset,
        scrub,
        resetIfCarriedOnMount,
        shouldResetOnFresh,
    }
}

export interface SavedFilterOptions<T extends Record<string, unknown>>
    extends SavedFilterKeyOptions,
        FilterCodecOptions<T> {
    placeStore?: Partial<Pick<PlaceStore, 'read' | 'write'>>
    window?: Window
}

export interface SavedFilter<T extends Record<string, unknown>> {
    readonly id: string
    readonly context?: string
    encode(snapshot: Partial<T> | T): string
    decode(encoded: string | null): T
    /** Resolves `current entry placeStore -> saved localStorage -> defaults`. */
    read(): T
    /** Records the effective filter snapshot on the current history entry only. Never touches `localStorage`. */
    record(snapshot: Partial<T> | T): void
    /** Calls `record(snapshot)` and persists to `localStorage`. Call only on explicit user changes. */
    save(snapshot: Partial<T> | T): void
    /** Records default on the current history entry and deletes the saved `localStorage` entry (Nullstill). */
    forget(): void
}

/**
 * Companion saved-filter helper for embedded / non-URL lists (consents, activities, overview widgets,
 * custom-codec lists) using the same codec, `settingsStorage`, and per-entry `placeStore` contract as `createUrlFilter`.
 */
export function createSavedFilter<T extends Record<string, unknown>>(options: SavedFilterOptions<T>): SavedFilter<T> {
    const { id, context, placeStore, window: targetWindow } = options
    const { encode, decode } = createFilterCodec(options)
    const entryArea = `saved-filter:${id}:${sanitizeTableSettingsContext(context)}`

    const resolveWindow = (): Window | undefined => targetWindow ?? realWindow
    const resolvePlaceStore = (): Partial<Pick<PlaceStore, 'read' | 'write'>> | undefined => placeStore ?? getPlaceStore()

    // No URL carries an embedded list's filters, so every value recorded on the open visit is remembered, per user.
    const visitKey = (): string | undefined => {
        const win = resolveWindow()
        const ids = win && readSignedInIds(win)
        let entryKey: unknown
        try {
            entryKey = (win?.history?.state as { key?: unknown } | null | undefined)?.key
        } catch {
            return undefined
        }
        if (!ids || typeof entryKey !== 'string' || entryKey === '' || entryKey === 'default') return undefined
        return `${entryArea}|${entryKey}|${ids.userId}|${ids.customerId}`
    }

    const recordEntry = (encoded: string): void => {
        rememberVisit(visitKey(), encoded)
        resolvePlaceStore()?.write?.(entryArea, encoded)
    }

    const read = (): T => {
        const currentVisit = visitKey()
        const visit = currentVisit ? visitRecords.get(currentVisit) : undefined
        if (visit !== undefined) return decode(visit)

        const entrySaved = resolvePlaceStore()?.read?.<unknown>(entryArea)
        if (typeof entrySaved === 'string') return decode(entrySaved)

        const win = resolveWindow()
        const storageKey = getSavedFilterStorageKey({ id, context }, win)
        if (storageKey) {
            const stored = readSavedFilterEnvelope(storageKey, win)
            if (stored !== undefined) return decode(stored)
        }

        return decode(null)
    }

    const record = (snapshot: Partial<T> | T): void => {
        recordEntry(encode(snapshot))
    }

    const save = (snapshot: Partial<T> | T): void => {
        const encoded = encode(snapshot)
        recordEntry(encoded)
        const win = resolveWindow()
        const storageKey = getSavedFilterStorageKey({ id, context }, win)
        if (!storageKey) return
        writeSavedFilterEnvelope(storageKey, encoded, win)
    }

    const forget = (): void => {
        recordEntry('')
        const win = resolveWindow()
        const storageKey = getSavedFilterStorageKey({ id, context }, win)
        if (!storageKey) return
        settingsStorage.remove(storageKey, win)
    }

    return {
        id,
        context,
        encode,
        decode,
        read,
        record,
        save,
        forget,
    }
}
