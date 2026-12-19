import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
    canReflowOnResize, computeMaxNoWrapCols, computeNoWrapCols, FALLBACK_NOWRAP_COLS,
    getLogicalCursorColumn, locateLogicalCursor, MAX_NOWRAP_COLS, measureMaxLineWidth,
    measureWidestWrappedLine, nextGrownCols,
} from '../src/frontends/lineWrap.ts'
import type { LineWrapBuffer, LineWrapLine } from '../src/frontends/lineWrap.ts'

/** Builds a fake xterm buffer. `wrapped` marks a row as a continuation of the row above. */
function buffer (rows: { text?: string, length?: number, wrapped?: boolean }[]): LineWrapBuffer {
    const lines: LineWrapLine[] = rows.map(row => ({
        isWrapped: !!row.wrapped,
        getTrimmedLength: () => row.length ?? row.text?.length ?? 0,
    }))
    return {
        length: lines.length,
        get: (index: number) => lines[index],
    }
}

describe('lineWrap buffer measurements', () => {
    it('measures the widest logical line, joining wrapped rows', () => {
        const lines = buffer([
            { text: 'x'.repeat(20) },
            { text: 'x'.repeat(20), wrapped: true },
            { text: 'x'.repeat(5), wrapped: true },
            { text: 'short' },
            { text: 'y'.repeat(20) },
            { text: 'y'.repeat(10), wrapped: true },
        ])
        assert.equal(measureMaxLineWidth(lines), 45)
    })

    it('returns 0 for an empty buffer and ignores trailing blank rows', () => {
        assert.equal(measureMaxLineWidth(buffer([])), 0)
        assert.equal(measureMaxLineWidth(buffer([{ text: '' }, { text: '' }])), 0)
    })

    it('only reports lines that are still wrapped', () => {
        const lines = buffer([
            { text: 'z'.repeat(100) },
            { text: 'x'.repeat(20) },
            { text: 'x'.repeat(20), wrapped: true },
            { text: 'x'.repeat(5), wrapped: true },
            { text: 'y'.repeat(20) },
            { text: 'y'.repeat(30), wrapped: true },
        ])
        assert.equal(measureWidestWrappedLine(lines), 50)
        assert.equal(measureWidestWrappedLine(buffer([{ text: 'z'.repeat(100) }])), 0)
    })
})

describe('lineWrap cursor mapping', () => {
    // 45 cells wrapped at 20 columns: rows of 20, 20 and 5 cells
    const wrapped = () => buffer([
        { text: 'b'.repeat(20) },
        { text: 'a'.repeat(20) },
        { text: 'a'.repeat(20), wrapped: true },
        { text: 'a'.repeat(5), wrapped: true },
    ])

    it('computes the logical cursor column inside a wrapped line', () => {
        assert.equal(getLogicalCursorColumn(wrapped(), 1, 7), 7)
        assert.equal(getLogicalCursorColumn(wrapped(), 2, 3), 23)
        assert.equal(getLogicalCursorColumn(wrapped(), 3, 5), 45)
        // cursor at the pending-wrap position of the first row
        assert.equal(getLogicalCursorColumn(wrapped(), 1, 20), 20)
    })

    it('locates a logical column after the line was merged into one row', () => {
        const merged = buffer([{ text: 'b'.repeat(20) }, { text: 'a'.repeat(45) }])
        assert.deepEqual(locateLogicalCursor(merged, 1, 45, 60), { row: 1, column: 45 })
        assert.deepEqual(locateLogicalCursor(merged, 1, 23, 60), { row: 1, column: 23 })
    })

    it('locates a logical column after the line was rewrapped to 20 columns', () => {
        const lines = wrapped()
        assert.deepEqual(locateLogicalCursor(lines, 1, 45, 20), { row: 3, column: 5 })
        assert.deepEqual(locateLogicalCursor(lines, 3, 23, 20), { row: 2, column: 3 })
        // exact row boundary: pending-wrap position at the end of the first row
        assert.deepEqual(locateLogicalCursor(lines, 3, 20, 20), { row: 1, column: 20 })
        assert.deepEqual(locateLogicalCursor(lines, 1, 21, 20), { row: 2, column: 1 })
        assert.deepEqual(locateLogicalCursor(lines, 1, 40, 20), { row: 2, column: 20 })
        assert.deepEqual(locateLogicalCursor(lines, 1, 41, 20), { row: 3, column: 1 })
    })

    it('round-trips the cursor column through wrap and unwrap', () => {
        for (const column of [0, 1, 19, 20, 21, 39, 40, 41, 45]) {
            const located = locateLogicalCursor(wrapped(), 1, column, 20)
            assert.equal(getLogicalCursorColumn(wrapped(), located.row, located.column), column)
        }
    })

    it('handles an empty cursor line and out-of-range columns', () => {
        const lines = buffer([{ text: '' }, { text: '' }])
        assert.deepEqual(locateLogicalCursor(lines, 0, 5, 80), { row: 0, column: 5 })
        // beyond the last row's content the column is kept on that row and clamped to cols
        assert.deepEqual(locateLogicalCursor(lines, 0, 120, 80), { row: 0, column: 80 })
    })
})

describe('lineWrap column sizing', () => {
    it('grows geometrically when output wraps', () => {
        assert.equal(nextGrownCols(85, 80, 80, 1024), 160)
        assert.equal(nextGrownCols(200, 80, 80, 1024), 200)
        assert.equal(nextGrownCols(160, 80, 80, 1024), 160)
    })

    it('never grows past the maximum, and never shrinks', () => {
        assert.equal(nextGrownCols(2000, 900, 80, 1024), 1024)
        // already above the maximum (e.g. after zooming in): keep the current width
        assert.equal(nextGrownCols(1200, 1100, 80, 1024), 1100)
    })

    it('fits the widest line with one cell of headroom when everything fits in the viewport', () => {
        const base = { viewportCols: 80, currentCols: 320, maxCols: 1024, reflow: true }
        assert.equal(computeNoWrapCols({ ...base, neededCols: 0 }), 80)
        assert.equal(computeNoWrapCols({ ...base, neededCols: 80 }), 80)
        assert.equal(computeNoWrapCols({ ...base, neededCols: 150 }), 151)
        assert.equal(computeNoWrapCols({ ...base, currentCols: 80, neededCols: 150 }), 151)
    })

    it('never shrinks below the viewport and caps at maxCols', () => {
        const base = { viewportCols: 80, currentCols: 80, maxCols: 300, reflow: true }
        assert.equal(computeNoWrapCols({ ...base, neededCols: 900 }), 300)
        assert.equal(computeNoWrapCols({ ...base, viewportCols: 400, currentCols: 80, neededCols: 900 }), 400)
    })

    it('starts wide when xterm cannot reflow existing wrapped rows', () => {
        const base = { viewportCols: 80, currentCols: 80, neededCols: 0, maxCols: MAX_NOWRAP_COLS, reflow: false }
        assert.equal(computeNoWrapCols(base), FALLBACK_NOWRAP_COLS)
        // no shrinking while in this mode
        assert.equal(computeNoWrapCols({ ...base, currentCols: 1200, maxCols: 2048 }), 1200)
        // but it follows the viewport when the window grows past the fallback width
        assert.equal(computeNoWrapCols({ ...base, viewportCols: 1500 }), 1500)
        // and stays within the maximum
        assert.equal(computeNoWrapCols({ ...base, maxCols: 600 }), 600)
    })
})

describe('lineWrap xterm capabilities', () => {
    it('detects whether xterm will reflow on resize', () => {
        assert.equal(canReflowOnResize({}), true)
        assert.equal(canReflowOnResize({ windowsPty: { backend: 'conpty', buildNumber: 22621 } }), true)
        assert.equal(canReflowOnResize({ windowsPty: { backend: 'conpty', buildNumber: 21376 } }), true)
        // legacy ConPTY builds do not reflow
        assert.equal(canReflowOnResize({ windowsPty: { backend: 'conpty', buildNumber: 19045 } }), false)
        assert.equal(canReflowOnResize({ windowsPty: { backend: 'winpty', buildNumber: 22621 } }), false)
        assert.equal(canReflowOnResize({ windowsMode: true }), false)
    })

    it('keeps the wide buffer canvas within a safe size', () => {
        assert.equal(computeMaxNoWrapCols(8, 1), 1024)
        assert.equal(computeMaxNoWrapCols(9, 1), Math.floor(8192 / 9))
        // fractional cell widths are rounded up to whole device pixels
        assert.equal(computeMaxNoWrapCols(8, 1.5), Math.floor(8192 / 12))
        assert.equal(computeMaxNoWrapCols(0, 1), MAX_NOWRAP_COLS)
        assert.equal(computeMaxNoWrapCols(8, 0), MAX_NOWRAP_COLS)
        assert.equal(computeMaxNoWrapCols(10000, 1), 2)
    })
})

describe('no-wrap mode xterm internals', () => {
    // No-wrap mode goes through private xterm internals. If an upgrade renames them or
    // changes the reflow rules, fail here instead of silently breaking the mode.
    const require = createRequire(import.meta.url)
    const entry = require.resolve('@xterm/xterm')
    const packageRoot = path.resolve(path.dirname(entry), '..')
    const libSource = readFileSync(entry, 'utf8')
    const readSource = (relative: string) => readFileSync(path.join(packageRoot, 'src', relative), 'utf8')

    it('keeps the scrollbar widget and visibility values horizontal scrolling relies on', () => {
        const viewport = readSource('browser/Viewport.ts')
        assert.match(viewport, /private _scrollableElement/, 'Viewport no longer has _scrollableElement')
        assert.match(viewport, /horizontal: ScrollbarVisibility\.Hidden/, 'Viewport no longer starts with a hidden horizontal scrollbar')
        const scrollable = readSource('vs/base/common/scrollable.ts')
        assert.match(scrollable, /Auto = 1/, 'ScrollbarVisibility.Auto is no longer 1')
        assert.match(scrollable, /Hidden = 2/, 'ScrollbarVisibility.Hidden is no longer 2')
    })

    it('still offers the buffer, cursor and input hooks no-wrap mode uses', () => {
        assert.match(libSource, /reflowCursorLine/, 'the reflowCursorLine option is gone')
        assert.match(libSource, /onUserInput/, 'coreService.onUserInput is gone')
        assert.match(libSource, /getTrimmedLength/, 'BufferLine.getTrimmedLength is gone')
        const bufferLine = readSource('common/buffer/BufferLine.ts')
        assert.match(bufferLine, /public getTrimmedLength\s*\(/, 'BufferLine no longer exposes getTrimmedLength()')
        assert.match(bufferLine, /public isWrapped/, 'BufferLine no longer exposes isWrapped')
    })

    it('mirrors xterm\'s reflow capability check', () => {
        const buffer = readSource('common/buffer/Buffer.ts')
        assert.match(buffer, /windowsPty\.backend === 'conpty' && windowsPty\.buildNumber >= 21376/, 'xterm changed when ConPTY reflows on resize')
        assert.match(buffer, /this\._hasScrollback && !this\._optionsService\.rawOptions\.windowsMode/, 'xterm changed how windowsMode disables reflow')
    })
})
