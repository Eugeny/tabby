/**
 * Buffer measuring helpers for the unwrapped ("no line wrap") terminal mode.
 *
 * xterm.js always wraps text at its column count and has no horizontal scrolling. To emulate
 * unwrapped lines, Tabby keeps the xterm buffer wider than the viewport: columns are added
 * when a line would wrap, xterm's scrollbar widget is enabled on the horizontal axis and the
 * screen element is shifted as it scrolls. These helpers operate on xterm's internal
 * BufferLine objects (which expose `isWrapped` and `getTrimmedLength()`) and are kept free of
 * DOM and xterm imports so they can be unit tested.
 */

export interface LineWrapLine {
    readonly isWrapped: boolean
    getTrimmedLength: () => number
}

export interface LineWrapBuffer {
    readonly length: number
    get: (index: number) => LineWrapLine | undefined
}

export interface LineWrapTerminalOptions {
    windowsMode?: boolean
    windowsPty?: {
        backend?: string
        buildNumber?: number
    }
}

/** Upper bound for the extra-wide buffer used in no-wrap mode. */
export const MAX_NOWRAP_COLS = 1024
/** The wide buffer's canvas may not exceed this many device pixels. */
export const MAX_NOWRAP_CANVAS_PX = 8192
/** Column count used when xterm cannot reflow lines, so widening cannot unwrap them. */
export const FALLBACK_NOWRAP_COLS = 1024

/**
 * Whether xterm will reflow the normal buffer when it is resized. This mirrors
 * Buffer._isReflowEnabled in @xterm/xterm 6: winpty, legacy ConPTY builds and windowsMode do
 * not reflow, so wrapped rows cannot be merged back into one line there.
 */
export function canReflowOnResize (options: LineWrapTerminalOptions): boolean {
    if (options.windowsMode) {
        return false
    }
    const windowsPty = options.windowsPty
    if (windowsPty?.buildNumber) {
        return windowsPty.backend === 'conpty' && windowsPty.buildNumber >= 21376
    }
    return true
}

/**
 * Maximum column count whose canvas stays within the safe size for the current font/DPI.
 * WebGL canvases are allocated at `cols * cellWidth * devicePixelRatio` device pixels wide.
 */
export function computeMaxNoWrapCols (cellWidthCss: number, devicePixelRatio: number, maxCanvasPx = MAX_NOWRAP_CANVAS_PX): number {
    if (!(cellWidthCss > 0) || !(devicePixelRatio > 0)) {
        return MAX_NOWRAP_COLS
    }
    const deviceCellWidth = Math.max(1, Math.ceil(cellWidthCss * devicePixelRatio))
    return Math.max(2, Math.min(MAX_NOWRAP_COLS, Math.floor(maxCanvasPx / deviceCellWidth)))
}

/**
 * Widest logical line in the buffer, in cells. Rows that continue a wrapped line
 * (`isWrapped`) contribute their trimmed length to the line above.
 */
export function measureMaxLineWidth (lines: LineWrapBuffer): number {
    let max = 0
    let width = 0
    for (let y = 0; y < lines.length; y++) {
        const line = lines.get(y)
        if (!line) {
            continue
        }
        if (line.isWrapped) {
            width += line.getTrimmedLength()
        } else {
            width = line.getTrimmedLength()
        }
        if (width > max) {
            max = width
        }
    }
    return max
}

/**
 * Widest logical line that still has wrapped continuation rows. Only wrapped lines can be
 * wider than the current column count, so this is the cheap check run after output.
 */
export function measureWidestWrappedLine (lines: LineWrapBuffer): number {
    let max = 0
    let width = 0
    for (let y = 0; y < lines.length; y++) {
        const line = lines.get(y)
        if (!line) {
            continue
        }
        if (line.isWrapped) {
            width += line.getTrimmedLength()
            if (width > max) {
                max = width
            }
        } else {
            width = line.getTrimmedLength()
        }
    }
    return max
}

/** First row of the logical line containing `row`. */
export function findLineStart (lines: LineWrapBuffer, row: number): number {
    let start = row
    while (start > 0 && lines.get(start)?.isWrapped) {
        start--
    }
    return start
}

/** Column the cursor occupies within its logical (unwrapped) line. */
export function getLogicalCursorColumn (lines: LineWrapBuffer, cursorRow: number, cursorColumn: number): number {
    const start = findLineStart(lines, cursorRow)
    let column = cursorColumn
    for (let y = start; y < cursorRow; y++) {
        column += lines.get(y)?.getTrimmedLength() ?? 0
    }
    return column
}

/**
 * Locates a logical column within the (possibly rewrapped) row chain containing `row`.
 * Used to restore the cursor after xterm reflows its line: xterm moves the cursor to the
 * merged or rewrapped row but keeps the old intra-row column.
 */
export function locateLogicalCursor (lines: LineWrapBuffer, row: number, column: number, cols: number): { row: number, column: number } {
    const start = findLineStart(lines, row)
    let remaining = Math.max(0, column)
    let y = start
    while (y < lines.length) {
        const length = lines.get(y)?.getTrimmedLength() ?? 0
        const next = lines.get(y + 1)
        if (remaining <= length || !next || !next.isWrapped) {
            return { row: y, column: Math.max(0, Math.min(remaining, cols)) }
        }
        remaining -= length
        y++
    }
    return { row: start, column: Math.max(0, Math.min(column, cols)) }
}

/**
 * Columns to grow to when output wrapped at `currentCols`: jump to the widest wrapped line,
 * growing geometrically so streaming output does not resize the PTY for every line.
 */
export function nextGrownCols (neededCols: number, currentCols: number, viewportCols: number, maxCols = MAX_NOWRAP_COLS): number {
    const cap = Math.max(currentCols, viewportCols, maxCols)
    return Math.min(Math.max(neededCols, currentCols * 2, viewportCols), cap)
}

/**
 * Target column count for no-wrap mode from the viewport size and buffer contents.
 * Returns viewportCols when everything fits, the widest line (+1 cell of headroom) when the
 * buffer holds wider lines, and never less than the viewport.
 */
export function computeNoWrapCols (options: {
    viewportCols: number
    currentCols: number
    neededCols: number
    maxCols: number
    reflow: boolean
}): number {
    const cap = Math.max(options.viewportCols, options.maxCols)
    if (!options.reflow) {
        // Without reflow, widening cannot unwrap existing rows and narrowing would wrap more,
        // so pick the widest supported buffer up front and only grow with the viewport.
        const fallback = Math.min(Math.max(options.viewportCols, FALLBACK_NOWRAP_COLS), cap)
        return Math.max(Math.min(options.currentCols, cap), fallback)
    }
    const needed = Math.max(options.viewportCols, options.neededCols)
    const target = needed > options.viewportCols ? needed + 1 : needed
    return Math.min(Math.max(options.viewportCols, target), cap)
}
