import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { shouldIgnoreWindowsIMEKeyDown } from '../src/frontends/windowsIme.ts'

describe('shouldIgnoreWindowsIMEKeyDown', () => {
    it('ignores keydown with VK_NONAME (252) on Windows while composing', () => {
        assert.equal(
            shouldIgnoreWindowsIMEKeyDown(true, { type: 'keydown', keyCode: 252, isComposing: true }),
            true,
        )
    })

    it('does not ignore keyCode 252 after composition ends or on non-keydown events', () => {
        assert.equal(
            shouldIgnoreWindowsIMEKeyDown(true, { type: 'keydown', keyCode: 252, isComposing: false }),
            false,
        )
        assert.equal(
            shouldIgnoreWindowsIMEKeyDown(true, { type: 'keyup', keyCode: 252, isComposing: true }),
            false,
        )
        assert.equal(
            shouldIgnoreWindowsIMEKeyDown(true, { type: 'keypress', keyCode: 252, isComposing: true }),
            false,
        )
    })

    it('does not ignore meaningful keyCodes (e.g. Enter or Process/229) even while composing', () => {
        assert.equal(
            shouldIgnoreWindowsIMEKeyDown(true, { type: 'keydown', keyCode: 13, isComposing: true }),
            false,
        )
        assert.equal(
            shouldIgnoreWindowsIMEKeyDown(true, { type: 'keydown', keyCode: 229, isComposing: true }),
            false,
        )
    })

    it('does not ignore events on non-Windows platforms', () => {
        assert.equal(
            shouldIgnoreWindowsIMEKeyDown(false, { type: 'keydown', keyCode: 252, isComposing: true }),
            false,
        )
    })

    it('prevents mid-composition keyCode 252 from flushing preedit while preserving _keyDownSeen', () => {
        // Mirrors xterm 6.0.0 CoreBrowserTerminal._keyDown order:
        // 1) mark _keyDownSeen = true
        // 2) run customKeyEventHandler (returns false to stop xterm handling)
        // 3) run CompositionHelper.keydown (flushes preedit for keys outside 20/229/16/17/18)
        const runSequence = (withGuard: boolean) => {
            const onData: string[] = []
            let keyDownSeen = false
            let isComposing = false
            let preedit = ''

            const compositionStart = () => {
                isComposing = true
                preedit = ''
            }
            const compositionUpdate = (text: string) => {
                preedit = text
            }
            const keyDown = (event: { type: string, keyCode: number, isComposing: boolean }) => {
                keyDownSeen = true
                if (withGuard && shouldIgnoreWindowsIMEKeyDown(true, event)) {
                    return false
                }
                if (isComposing && ![20, 229, 16, 17, 18].includes(event.keyCode)) {
                    onData.push(preedit)
                }
                return true
            }
            const compositionEnd = (finalText: string) => {
                isComposing = false
                onData.push(finalText)
            }

            compositionStart()
            compositionUpdate('今天下午三点开评审')
            keyDown({ type: 'keydown', keyCode: 252, isComposing: true })
            assert.equal(keyDownSeen, true)
            if (withGuard) {
                assert.deepEqual(onData, [])
            }
            compositionEnd('今天下午3点开评审会。')

            return onData
        }

        // Without guard: preedit is flushed mid-composition, then final text is sent again
        assert.deepEqual(runSequence(false), ['今天下午三点开评审', '今天下午3点开评审会。'])
        // With guard: mid-composition 252 is ignored and only the final commit reaches onData
        assert.deepEqual(runSequence(true), ['今天下午3点开评审会。'])
    })
})
