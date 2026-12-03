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

const place = await import('./place.ts')
const { goBackTo } = await import('./goBackTo.ts')

describe('goBackTo (ASMA-9190)', () => {
    after(() => {
        const defaultPlace = (globalDom.window as unknown as { __ASMA__SHELL__?: { place?: import('./place.ts').PlaceStore } })
            .__ASMA__SHELL__?.place
        if (defaultPlace) place.__disposePlaceStoreForTests__(defaultPlace)
    })
    it('calls history.back() when cameFrom matches the parent route', () => {
        let backCount = 0
        let fallbackCount = 0
        goBackTo(
            (previous) => previous.pathname === '/customers',
            () => {
                fallbackCount += 1
            },
            {
                history: {
                    back: () => {
                        backCount += 1
                    },
                },
                placeStore: {
                    cameFrom: (match) => match(new URL('https://dev.adopus.no/customers?dir.cust=active%3Dtrue')),
                },
            },
        )
        assert.equal(backCount, 1)
        assert.equal(fallbackCount, 0)
    })

    it('runs fallback when origin does not match parent or placeStore is missing', () => {
        let backCount = 0
        let fallbackCount = 0
        goBackTo(
            (previous) => previous.pathname === '/customers',
            () => {
                fallbackCount += 1
            },
            {
                history: {
                    back: () => {
                        backCount += 1
                    },
                },
                placeStore: {
                    cameFrom: (match) => match(new URL('https://dev.adopus.no/calendar')),
                },
            },
        )
        assert.equal(backCount, 0)
        assert.equal(fallbackCount, 1)

        goBackTo(
            () => true,
            () => {
                fallbackCount += 1
            },
            {
                history: {
                    back: () => {
                        backCount += 1
                    },
                },
            },
        )
        assert.equal(backCount, 0)
        assert.equal(fallbackCount, 2)
    })
})
