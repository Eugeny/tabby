import assert from 'node:assert/strict'
import test from 'node:test'
import { keepaliveIntervalSeconds } from '../src/session/keepalive.ts'

test('rounds positive keepalive intervals to at least one second', () => {
    for (const ms of [1, 60, 100, 499, 500]) {
        assert.equal(keepaliveIntervalSeconds(ms), 1)
    }
    assert.equal(keepaliveIntervalSeconds(1500), 2)
    assert.equal(keepaliveIntervalSeconds(5000), 5)
    assert.equal(keepaliveIntervalSeconds(60000), 60)
})

test('omits disabled or invalid keepalive intervals', () => {
    for (const ms of [0, undefined, null, -1, NaN, Infinity]) {
        assert.equal(keepaliveIntervalSeconds(ms), undefined)
    }
})
