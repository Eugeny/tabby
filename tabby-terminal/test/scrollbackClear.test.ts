import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { followOutputAfterScrollbackClear } from '../src/frontends/scrollbackClear.ts'

// The installed xterm.js, so that the test fails if an upgrade renames the state it resets
const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/xterm')

function write (term: any, data: string): Promise<void> {
    return new Promise(resolve => term.write(data, resolve))
}

function lines (prefix: string, count: number): string {
    let out = ''
    for (let i = 0; i < count; i++) {
        out += `${prefix} ${i}\r\n`
    }
    return out
}

// A terminal with 90 lines of scrollback, scrolled up by 20 lines
async function scrolledUp (): Promise<{ term: any, clears: number[] }> {
    const term = new Terminal({ cols: 80, rows: 10, scrollback: 1000, allowProposedApi: true })
    const clears: number[] = []
    followOutputAfterScrollbackClear(term, () => clears.push(term.buffer.active.length))
    await write(term, lines('history', 100))
    term.scrollLines(-20)
    assert.equal(term.buffer.active.viewportY, term.buffer.active.baseY - 20)
    return { term, clears }
}

describe('followOutputAfterScrollbackClear', () => {
    it('follows the output written after ESC[3J when the user had scrolled up', async () => {
        const { term, clears } = await scrolledUp()
        await write(term, '\x1b[H\x1b[2J\x1b[3J')
        // xterm's own handler still cleared the scrollback
        assert.equal(term.buffer.active.length, term.rows)
        assert.equal(clears.length, 1)

        // what a program that redraws its history writes next
        await write(term, lines('again', 50))
        assert.equal(term.buffer.active.baseY, 41)
        assert.equal(term.buffer.active.viewportY, term.buffer.active.baseY)
    })

    it('does the same for DECSED ESC[?3J', async () => {
        const { term, clears } = await scrolledUp()
        await write(term, '\x1b[?3J' + lines('again', 50))
        assert.equal(clears.length, 1)
        assert.equal(term.buffer.active.viewportY, term.buffer.active.baseY)
    })

    it('keeps the scroll position when output continues without a clear', async () => {
        const { term, clears } = await scrolledUp()
        const viewportY = term.buffer.active.viewportY
        await write(term, '\x1b[H\x1b[2J\x1b[J' + lines('more', 50))
        assert.deepEqual(clears, [])
        assert.equal(term.buffer.active.viewportY, viewportY)
    })

    it('leaves the scroll position alone when the alternate screen clears', async () => {
        const { term, clears } = await scrolledUp()
        const viewportY = term.buffer.active.viewportY
        await write(term, '\x1b[?1049h\x1b[3J\x1b[?1049l' + lines('more', 5))
        assert.deepEqual(clears, [])
        assert.equal(term.buffer.active.viewportY, viewportY)
    })

    it('does nothing when there is no scrollback', async () => {
        const term = new Terminal({ cols: 80, rows: 10, scrollback: 1000, allowProposedApi: true })
        let cleared = false
        followOutputAfterScrollbackClear(term, () => { cleared = true })
        await write(term, lines('short', 3) + '\x1b[3J')
        assert.equal(cleared, false)
    })
})
