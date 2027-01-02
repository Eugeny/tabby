import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TerminalStreamProcessor, type NewlineMode } from '../src/middleware/streamProcessing.ts'

function output (outputNewlines: NewlineMode, ...chunks: string[]): string {
    const processor = new TerminalStreamProcessor({ inputMode: null, inputNewlines: null, outputMode: null, outputNewlines })
    const received: Buffer[] = []
    processor.outputToTerminal$.subscribe(data => received.push(data))
    for (const chunk of chunks) {
        processor.feedFromSession(Buffer.from(chunk))
    }
    processor.close()
    return Buffer.concat(received).toString()
}

test('forced output newlines treat a split CRLF as a single line break', () => {
    for (const mode of ['crlf', 'lf', 'cr'] as const) {
        const input = 'one\r\n\r\ntwo\rthree\nfour\r'
        const expected = output(mode, input)
        for (let i = 0; i <= input.length; i++) {
            assert.equal(output(mode, input.slice(0, i), '', input.slice(i)), expected, `${mode} split at ${i}`)
        }
    }
})

test('a chunk containing only the paired LF does not consume the next line break', () => {
    assert.equal(output('crlf', 'one\r', '\n', '\ntwo\r'), 'one\r\n\r\ntwo\r\n')
})

test('keep and implicit modes still process CR and LF independently', () => {
    assert.equal(output(null, 'one\r', '\ntwo'), 'one\r\ntwo')
    assert.equal(output('implicit_cr', 'one\r', '\ntwo'), 'one\r\r\ntwo')
    assert.equal(output('implicit_lf', 'one\r', '\ntwo'), 'one\r\n\ntwo')
})
