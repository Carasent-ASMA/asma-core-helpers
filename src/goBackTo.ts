import type { History } from 'history'

import { history as defaultHistory } from './g-definitions.js'
import { getPlaceStore, type PlaceStore } from './place.js'

export interface GoBackToOptions {
    history?: Pick<History, 'back'>
    placeStore?: Pick<PlaceStore, 'cameFrom'>
}

/**
 * Header Back navigation (`ASMA-8971`): returns via native `history.back()` when `placeStore.cameFrom(isParent)`
 * confirms the current entry was pushed from the owning parent route, preserving its place (scroll, paging,
 * filters, opened-row focus). Falls back to `fallback()` when opened directly, reloaded without origin, or
 * reached from elsewhere.
 */
export function goBackTo(
    isParent: (previous: URL) => boolean,
    fallback: () => void,
    options?: GoBackToOptions,
): void {
    const store = options?.placeStore ?? getPlaceStore()
    if (store?.cameFrom(isParent)) {
        ;(options?.history ?? defaultHistory).back()
        return
    }
    fallback()
}
