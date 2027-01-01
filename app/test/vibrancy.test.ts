import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyWindowBlur } from '../lib/vibrancy.ts'

function captureConsoleErrors (): { errors: unknown[], restore: () => void } {
    const original = console.error
    const errors: unknown[] = []
    console.error = (...args: unknown[]) => {
        errors.push(args[1])
    }
    return { errors, restore: () => { console.error = original } }
}

describe('applyWindowBlur', () => {
    it('handles a rejected glasstron setBlur promise without an unhandled rejection', async () => {
        // glasstron's linux setBlur rejects with Bad window on Wayland and Bad atom on Xorg.
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
        process.on('unhandledRejection', onUnhandled)
        const { errors, restore } = captureConsoleErrors()
        try {
            applyWindowBlur({ setBlur: () => Promise.reject(new Error('Bad window')) }, true)
            await new Promise(resolve => setImmediate(resolve))
            assert.deepEqual(unhandled, [])
            assert.equal(errors.length, 1)
            assert.match(String(errors[0]), /Bad window/)
        } finally {
            restore()
            process.off('unhandledRejection', onUnhandled)
        }
    })

    it('handles a synchronously throwing setBlur', () => {
        const { errors, restore } = captureConsoleErrors()
        try {
            applyWindowBlur({
                setBlur: () => {
                    throw new Error('Bad atom')
                },
            }, false)
            assert.equal(errors.length, 1)
            assert.match(String(errors[0]), /Bad atom/)
        } finally {
            restore()
        }
    })

    it('is a no-op when the window has no setBlur', () => {
        applyWindowBlur({}, true)
    })

    it('passes the enabled flag through to setBlur', () => {
        const calls: boolean[] = []
        applyWindowBlur({ setBlur: enabled => { calls.push(enabled) } }, false)
        assert.deepEqual(calls, [false])
    })
})
