import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import { installLazyBufferLine } from '../src/frontends/lazyBufferLine.ts'

const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/xterm')

function makeTerminal (cols = 80, rows = 5, scrollback = 10): any {
    const probe = new Terminal({ cols, rows, scrollback })
    const normal = probe._core._bufferService.buffers.normal
    installLazyBufferLine(normal.lines.get(0), normal)
    probe.dispose()
    return new Terminal({ cols, rows, scrollback, allowProposedApi: true })
}

function write (terminal: any, data: string): Promise<void> {
    return new Promise(resolve => terminal.write(data, resolve))
}

function lineCapacity (line: any): number {
    return line._data.length / 3
}

describe('lazy BufferLine storage', () => {
    it('stores empty lines without allocating a cell array', () => {
        const terminal = makeTerminal(80, 5, 10)
        const buffer = terminal._core._bufferService.buffer
        assert.equal(buffer.lines.length, 5)
        for (let y = 0; y < buffer.lines.length; y++) {
            assert.equal(lineCapacity(buffer.lines.get(y)), 0)
        }
        terminal.dispose()
    })

    it('treats cells beyond the backing array as default blank cells', () => {
        const terminal = makeTerminal(80, 5, 10)
        const line = terminal._core._bufferService.buffer.lines.get(0)
        assert.equal(line.getWidth(50), 1)
        assert.notEqual(line.hasWidth(50), 0)
        assert.equal(line.hasContent(50), 0)
        assert.equal(line.getFg(50), 0)
        assert.equal(line.getBg(50), 0)
        assert.deepEqual(line.get(50), [0, '', 1, 0])
        const cell: any = {}
        line.loadCell(50, cell)
        assert.equal(cell.content, 1 << 22)
        assert.equal(cell.fg, 0)
        assert.equal(cell.bg, 0)
        assert.equal(line.translateToString(false, 0, 5), '     ')
        assert.equal(line.translateToString(true), '')
        terminal.dispose()
    })

    it('keeps memory proportional to content when resizing to a very wide buffer', async () => {
        const terminal = makeTerminal(80, 5, 200)
        for (let i = 0; i < 20; i++) {
            await write(terminal, `line ${i}\r\n`)
        }
        terminal.resize(7000, 5)
        const buffer = terminal._core._bufferService.buffer
        let total = 0
        for (let y = 0; y < buffer.lines.length; y++) {
            const cap = lineCapacity(buffer.lines.get(y))
            assert.ok(cap < 100, `short line should not allocate 7000 cells (got ${cap})`)
            total += cap
        }
        assert.ok(total < 1000)

        const findLongLine = (): any => {
            for (let y = 0; y < buffer.lines.length; y++) {
                const line = buffer.lines.get(y)
                if (line.translateToString(true).includes('ZZZ')) {
                    return line
                }
            }
            return undefined
        }

        const longText = 'Z'.repeat(7000)
        await write(terminal, `${longText}\r\n`)
        const longLine = findLongLine()
        assert.equal(longLine.translateToString(true), longText)
        assert.ok(lineCapacity(longLine) >= 7000)

        // Wrapping and unwrapping the long line preserves its content and releases memory.
        terminal.resize(80, 5)
        assert.ok(findLongLine(), 'long line should survive reflow')
        let wrappedLines = 0
        for (let y = 0; y < buffer.lines.length; y++) {
            if (buffer.lines.get(y).isWrapped) {
                wrappedLines++
            }
        }
        assert.ok(wrappedLines > 1, 'long line should be wrapped at 80 columns')
        terminal.resize(7000, 5)
        const merged = findLongLine()
        assert.equal(merged.translateToString(true), longText)
        assert.equal(merged.isWrapped, false)
        terminal.dispose()
    })

    it('materializes cells when extended attributes are assigned directly', () => {
        const terminal = makeTerminal(80, 5, 10)
        const line = terminal._core._bufferService.buffer.lines.get(0)
        const HAS_EXTENDED = 0x10000000
        assert.equal(line.getBg(3) & HAS_EXTENDED, 0)
        line._extendedAttrs[3] = { imageId: 1 }
        assert.notEqual(line.getBg(3) & HAS_EXTENDED, 0)
        const cell: any = {}
        line.loadCell(3, cell)
        assert.notEqual(cell.bg & HAS_EXTENDED, 0)
        assert.equal(cell.extended, line._extendedAttrs[3])
        const clone = line.clone()
        assert.notEqual(clone.getBg(3) & HAS_EXTENDED, 0)
        clone._extendedAttrs[5] = { imageId: 2 }
        assert.notEqual(clone.getBg(5) & HAS_EXTENDED, 0)
        terminal.dispose()
    })

    it('preserves wide characters, edits, and colored fills', async () => {
        const terminal = makeTerminal(20, 4, 10)
        await write(terminal, 'a中b\r\n')
        await write(terminal, '\x1b[2;1H\x1b[44mblue\x1b[0m\r\n')
        await write(terminal, '\x1b[3;1Habcdef\x1b[3;2H\x1b[2P')
        await write(terminal, '\x1b[4;1Hxyz\x1b[4;2H\x1b[2@')
        const buffer = terminal._core._bufferService.buffer
        assert.equal(buffer.lines.get(0).translateToString(true), 'a中b')
        assert.equal(buffer.lines.get(0).getWidth(1), 2)
        assert.equal(buffer.lines.get(1).translateToString(true), 'blue')
        assert.notEqual(buffer.lines.get(1).getBg(0) & 0x3000000, 0)
        assert.equal(buffer.lines.get(2).translateToString(true), 'adef')
        assert.equal(buffer.lines.get(3).translateToString(true), 'x  yz')
        terminal.dispose()
    })
})
