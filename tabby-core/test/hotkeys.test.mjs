import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NEVER } from 'rxjs'
import { HotkeysService } from '../src/services/hotkeys.service.ts'

function pressFirstKey (t, key) {
    // Avoid registering DOM listeners. The hotkey observable still checks for focused inputs.
    globalThis.document = { querySelectorAll: () => [] }
    t.after(() => { delete globalThis.document })
    const hotkeys = { 'ctrl-c': ['Ctrl-C'], paste: ['Ctrl-V'] }
    const service = new HotkeysService({ run: fn => fn() }, { ready$: NEVER, store: { hotkeys } }, [], { platform: 'Linux' })
    const fired = []
    service.unfilteredHotkey$.subscribe(id => fired.push(id))

    // xterm asks whether to consume the same key after dispatching it to Tabby.
    service.pushKeyEvent('keydown', { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, timeStamp: 1 })
    return { fired, claimed: service.matchActiveHotkey(true) }
}

for (const [key, id] of [['c', 'ctrl-c'], ['v', 'paste']]) {
    test(`consumes ${id} even when it is the first keystroke`, t => {
        const { fired, claimed } = pressFirstKey(t, key)
        assert.deepEqual(fired, [id])
        assert.equal(claimed, id)
    })
}

test('leaves an unbound first keystroke to the terminal', t => {
    assert.deepEqual(pressFirstKey(t, 'x'), { fired: [], claimed: null })
})
