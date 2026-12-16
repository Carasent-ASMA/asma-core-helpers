import { realWindow } from './getSubdomain.js'
import { getTableSettingsKey } from './tableSettingsKey.js'

/** Storage key suffix for per-user, per-tenant saved list filters (ASMA-9441, KEEP-1..8). */
export const SAVED_FILTER_STORAGE_SUFFIX = ':filters'

/** Current envelope schema version for saved list filters. */
export const SAVED_FILTER_SCHEMA_VERSION = 1

/** Hard per-list serialized payload cap (32 KiB); oversized saves are rejected without truncation. */
export const SAVED_FILTER_MAX_BYTES = 32 * 1024

export interface SavedFilterKeyOptions {
    /**
     * Explicit, stable list identifier (e.g. `chat.list`, `storage.sessions-active`). Must never contain a
     * patient, questionnaire, answer, or record id.
     */
    id: string
    /** Optional static view discriminator (e.g. `ME`, `RECIPIENT`, `ACTIVE`, `CLOSED`). */
    context?: string
}

const textEncoder = new TextEncoder()

function getLocalStorage(win: Window | undefined): Storage | undefined {
    try {
        return win?.localStorage
    } catch {
        return undefined
    }
}

/**
 * Exception-safe browser `localStorage` gateway for saved list settings (ASMA-9441, KEEP-8).
 * Blocked, private-mode, quota-full, or getter-throwing storage never throws, logs, or renders error UI.
 */
export const settingsStorage = {
    get(key: string, win: Window | undefined = realWindow): string | null {
        try {
            return getLocalStorage(win)?.getItem(key) ?? null
        } catch {
            return null
        }
    },
    set(key: string, value: string, win: Window | undefined = realWindow): boolean {
        try {
            const storage = getLocalStorage(win)
            if (!storage) return false
            storage.setItem(key, value)
            return true
        } catch {
            return false
        }
    },
    remove(key: string, win: Window | undefined = realWindow): void {
        try {
            getLocalStorage(win)?.removeItem(key)
        } catch {
            // Blocked storage: nothing to remove.
        }
    },
}

/** Builds `${getTableSettingsKey(id, { context })}:filters`, or `undefined` when identity or id is invalid. */
export function getSavedFilterStorageKey(
    saved: SavedFilterKeyOptions,
    win: Window | undefined = realWindow,
): string | undefined {
    const base = getTableSettingsKey(saved.id, { context: saved.context, window: win })
    return base ? `${base}${SAVED_FILTER_STORAGE_SUFFIX}` : undefined
}

/**
 * Reads a saved filter payload string from `settingsStorage`.
 * - Missing value -> `undefined`.
 * - Unknown newer schema (`v > current`) -> `undefined` without deleting.
 * - Corrupt JSON, non-object, wrong version, or non-string `filters` -> best-effort removal + `undefined`.
 */
export function readSavedFilterEnvelope(key: string, win: Window | undefined = realWindow): string | undefined {
    const raw = settingsStorage.get(key, win)
    if (raw === null) return undefined

    let parsed: unknown
    try {
        parsed = JSON.parse(raw) as unknown
    } catch {
        settingsStorage.remove(key, win)
        return undefined
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        settingsStorage.remove(key, win)
        return undefined
    }

    const record = parsed as Record<string, unknown>
    const version = record['v']
    const filters = record['filters']
    if (typeof version === 'number' && Number.isInteger(version) && version > SAVED_FILTER_SCHEMA_VERSION) {
        return undefined
    }

    if (version !== SAVED_FILTER_SCHEMA_VERSION || typeof filters !== 'string') {
        settingsStorage.remove(key, win)
        return undefined
    }

    return filters
}

/**
 * Persists a saved filter payload string into `settingsStorage`.
 * - Empty string (`''`, all-default) removes the key.
 * - Payloads exceeding `SAVED_FILTER_MAX_BYTES` are rejected cleanly without writing or truncating.
 */
export function writeSavedFilterEnvelope(
    key: string,
    encodedFilters: string,
    win: Window | undefined = realWindow,
): boolean {
    if (encodedFilters === '') {
        settingsStorage.remove(key, win)
        return true
    }

    const payload = JSON.stringify({ v: SAVED_FILTER_SCHEMA_VERSION, filters: encodedFilters })
    if (textEncoder.encode(payload).byteLength > SAVED_FILTER_MAX_BYTES) {
        return false
    }

    return settingsStorage.set(key, payload, win)
}
