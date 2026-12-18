import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    getBirthDateFromNorwegianPersonalNumber,
    validateNorwegianPersonalNumberAndGetBirthDate,
} from './validateNorwegianPersonalNumber.js'

describe('validateNorwegianPersonalNumberAndGetBirthDate', () => {
    it('reads the birth date of a D-number by subtracting 4 from the first day digit (ASMA-9555)', () => {
        assert.deepEqual(validateNorwegianPersonalNumberAndGetBirthDate('67042808854'), {
            class: 'DNUMBER',
            birthDate: '27.04.1928',
        })
    })

    it('keeps the second day digit of a D-number in place', () => {
        const cases: Array<[string, string]> = [
            ['41019012393', '01.01.1990'],
            ['50050178967', '10.05.2001'],
            ['71128545608', '31.12.1985'],
        ]

        for (const [dNumber, birthDate] of cases) {
            assert.deepEqual(
                validateNorwegianPersonalNumberAndGetBirthDate(dNumber),
                { class: 'DNUMBER', birthDate },
                `D-number ${dNumber}`,
            )
        }
    })

    it('leaves the birth date of a regular personal number unchanged', () => {
        assert.deepEqual(validateNorwegianPersonalNumberAndGetBirthDate('31019012312'), {
            class: 'REAL',
            birthDate: '31.01.1990',
        })
    })
})

describe('getBirthDateFromNorwegianPersonalNumber', () => {
    it('returns the real birth date for a D-number', () => {
        assert.equal(getBirthDateFromNorwegianPersonalNumber('67042808854'), '27.04.1928')
    })
})
