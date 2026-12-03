import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'

import { JSDOM } from 'jsdom'

// Same harness as `tableSettingsKey.test.ts`: a jsdom window is the global before the barrel is imported.
const dom = new JSDOM('', { url: 'https://dev.adopus.no/qnr-view?selected_qnr_id=q1&lang=en', pretendToBeVisual: true })
const GLOBAL_NAMES = ['window', 'document', 'localStorage', 'location'] as const

let definitions: typeof import('../g-definitions.ts')
let urlParams: typeof import('./urlParams.helpers.tsx')

before(async () => {
    const globals = globalThis as Record<string, unknown>
    for (const name of GLOBAL_NAMES) {
        Object.defineProperty(globals, name, {
            value: (dom.window as unknown as Record<string, unknown>)[name],
            configurable: true,
            writable: true,
        })
    }

    definitions = await import('../g-definitions.ts')
    urlParams = await import('./urlParams.helpers.tsx')
})

after(() => {
    for (const name of GLOBAL_NAMES) {
        delete (globalThis as Record<string, unknown>)[name]
    }
})

describe('deleteParamByName', () => {
    it('keeps the entry router state, so the Back button that depends on it survives', () => {
        const state = { qnrViewBackPath: 'admin-panel/adjust-templates/qnr-templates' }
        definitions.history.replace('/qnr-view?selected_qnr_id=q1&lang=en', state)

        urlParams.deleteParamByName('selected_qnr_id' as never)

        assert.equal(definitions.history.location.search, '?lang=en')
        assert.deepEqual(definitions.history.location.state, state)
    })
})
