/**
 * Lazy cell storage for xterm.js buffer lines.
 *
 * xterm always allocates `3 * cols` uint32 cells for every BufferLine, even when the line is
 * empty or only holds a few characters. No-wrap mode can make the buffer thousands of columns
 * wide, so with the default 25000-line scrollback that would allocate hundreds of megabytes or
 * gigabytes for mostly empty cells. These patches store only cells up to the last written column;
 * cells beyond the backing array behave like xterm's default blank cell (codepoint 0, width 1,
 * default colors). Lines with a non-default fill attribute (e.g. erase with a background color)
 * keep the original eager storage.
 *
 * The patches are installed once on xterm's internal prototypes and are transparent to the rest
 * of xterm: every BufferLine method behaves as it does on a fully allocated line.
 */

const CELL_SIZE = 3
const CELL_CONTENT = 0
const CELL_FG = 1
const CELL_BG = 2

const CODEPOINT_MASK = 0x1FFFFF
const IS_COMBINED_MASK = 0x200000
const HAS_CONTENT_MASK = 0x3FFFFF
const WIDTH_MASK = 0xC00000
const WIDTH_SHIFT = 22
const HAS_EXTENDED = 0x10000000
const PROTECTED = 0x20000000
const CM_MASK = 0x3000000

/** A default blank cell: no content, width 1, default fg/bg. Matches BufferLine's fill cell. */
const DEFAULT_BLANK_CONTENT = 1 << WIDTH_SHIFT

const PATCHED_LINE = Symbol('tabbyLazyBufferLine')
const PATCHED_BUFFER = Symbol('tabbyLazyBufferLineBuffer')

function stringFromCodePoint (codePoint: number): string {
    if (codePoint > 0xFFFF) {
        codePoint -= 0x10000
        return String.fromCharCode((codePoint >> 10) + 0xD800, (codePoint % 0x400) + 0xDC00)
    }
    return String.fromCharCode(codePoint)
}

function isDefaultBlank (content: number, fg: number, bg: number): boolean {
    return content === DEFAULT_BLANK_CONTENT && fg === 0 && bg === 0
}

function isDefaultBlankCell (cell: any): boolean {
    return isDefaultBlank(cell.content, cell.fg, cell.bg)
}

function capacity (line: any): number {
    return Math.floor(line._data.length / CELL_SIZE)
}

/** Grows the backing array, filling new cells with the default blank cell. */
function ensureCapacity (line: any, neededCells: number): void {
    const data: Uint32Array = line._data
    const oldCapacity = Math.floor(data.length / CELL_SIZE)
    if (neededCells <= oldCapacity) {
        return
    }
    const maxCells = Math.max(line.length, neededCells)
    const target = Math.min(Math.max(neededCells, Math.ceil(oldCapacity * 1.5) + 8), maxCells)
    const next = new Uint32Array(target * CELL_SIZE)
    for (let i = oldCapacity; i < target; i++) {
        next[i * CELL_SIZE + CELL_CONTENT] = DEFAULT_BLANK_CONTENT
    }
    next.set(data)
    line._data = next
}

function deleteKey (map: Record<number, any>, key: number): void {
    if (map[key] !== undefined) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete map[key]
    }
}

function clearCellMetadata (line: any, index: number): void {
    deleteKey(line._combined, index)
    deleteKey(line._extendedAttrs, index)
}

/**
 * Extended attributes are written directly by addons such as addon-image
 * (`line._extendedAttrs[x] = ...`). Keep the backing array in sync with those writes so cells
 * beyond the current capacity are materialized with the HAS_EXTENDED flag.
 */
function createExtendedAttrs (line: any): Record<number, any> {
    const target: Record<number, any> = {}
    return new Proxy(target, {
        set (obj, prop, value) {
            if (typeof prop === 'string' && value !== undefined) {
                const index = Number(prop)
                if (Number.isInteger(index) && index >= 0) {
                    ensureCapacity(line, index + 1)
                    line._data[index * CELL_SIZE + CELL_BG] |= HAS_EXTENDED
                }
            }
            return Reflect.set(obj, prop, value)
        },
    })
}

/**
 * Installs lazy BufferLine storage on the xterm.js classes used by the given line and buffer
 * instances. Safe to call repeatedly.
 */
export function installLazyBufferLine (line: Record<string, any>, buffer: Record<string, any>): void {
    const lineProto = Object.getPrototypeOf(line)
    if (!lineProto?.get || !lineProto?.getTrimmedLength) {
        return
    }
    if (!lineProto[PATCHED_LINE]) {
        lineProto[PATCHED_LINE] = true
        // eslint-disable-next-line @typescript-eslint/no-use-before-define
        patchLinePrototype(lineProto)
    }

    const bufferProto = Object.getPrototypeOf(buffer)
    if (bufferProto?.getBlankLine && !bufferProto[PATCHED_BUFFER]) {
        bufferProto[PATCHED_BUFFER] = true
        const originalGetBlankLine = bufferProto.getBlankLine
        bufferProto.getBlankLine = function (attr: any, isWrapped?: boolean): any {
            const cols: number = this._bufferService.cols
            const cell = this.getNullCell(attr)
            if (!isDefaultBlankCell(cell)) {
                return originalGetBlankLine.call(this, attr, isWrapped)
            }
            const blank = Object.create(lineProto)
            blank.isWrapped = !!isWrapped
            blank._combined = {}
            blank._data = new Uint32Array(0)
            blank.length = cols
            blank._extendedAttrs = createExtendedAttrs(blank)
            return blank
        }
    }
}

function patchLinePrototype (proto: any): void {
    proto.get = function (index: number): any {
        if (index >= capacity(this)) {
            return [0, '', 1, 0]
        }
        const base = index * CELL_SIZE
        const content = this._data[base + CELL_CONTENT]
        const cp = content & CODEPOINT_MASK
        return [
            this._data[base + CELL_FG],
            (content & IS_COMBINED_MASK)
                ? this._combined[index]
                : (cp) ? stringFromCodePoint(cp) : '',
            content >> WIDTH_SHIFT,
            (content & IS_COMBINED_MASK)
                ? this._combined[index].charCodeAt(this._combined[index].length - 1)
                : cp,
        ]
    }

    proto.set = function (index: number, value: any): void {
        const fg = value[0]
        const chars = value[1]
        const width = value[2]
        if (chars.length > 1) {
            ensureCapacity(this, index + 1)
            this._combined[index] = chars
            this._data[index * CELL_SIZE + CELL_CONTENT] = index | IS_COMBINED_MASK | (width << WIDTH_SHIFT)
            this._data[index * CELL_SIZE + CELL_FG] = fg
            return
        }
        const content = chars.charCodeAt(0) | (width << WIDTH_SHIFT)
        if (index >= capacity(this) && isDefaultBlank(content, fg, 0)) {
            return
        }
        ensureCapacity(this, index + 1)
        deleteKey(this._combined, index)
        this._data[index * CELL_SIZE + CELL_CONTENT] = content
        this._data[index * CELL_SIZE + CELL_FG] = fg
    }

    proto.getWidth = function (index: number): number {
        return index < capacity(this) ? this._data[index * CELL_SIZE + CELL_CONTENT] >> WIDTH_SHIFT : 1
    }

    proto.hasWidth = function (index: number): number {
        return index < capacity(this)
            ? this._data[index * CELL_SIZE + CELL_CONTENT] & WIDTH_MASK
            : DEFAULT_BLANK_CONTENT & WIDTH_MASK
    }

    proto.getFg = function (index: number): number {
        return index < capacity(this) ? this._data[index * CELL_SIZE + CELL_FG] : 0
    }

    proto.getBg = function (index: number): number {
        return index < capacity(this) ? this._data[index * CELL_SIZE + CELL_BG] : 0
    }

    proto.hasContent = function (index: number): number {
        return index < capacity(this) ? this._data[index * CELL_SIZE + CELL_CONTENT] & HAS_CONTENT_MASK : 0
    }

    proto.getCodePoint = function (index: number): number {
        if (index >= capacity(this)) {
            return 0
        }
        const content = this._data[index * CELL_SIZE + CELL_CONTENT]
        if (content & IS_COMBINED_MASK) {
            return this._combined[index].charCodeAt(this._combined[index].length - 1)
        }
        return content & CODEPOINT_MASK
    }

    proto.isCombined = function (index: number): number {
        return index < capacity(this) ? this._data[index * CELL_SIZE + CELL_CONTENT] & IS_COMBINED_MASK : 0
    }

    proto.getString = function (index: number): string {
        if (index >= capacity(this)) {
            return ''
        }
        const content = this._data[index * CELL_SIZE + CELL_CONTENT]
        if (content & IS_COMBINED_MASK) {
            return this._combined[index]
        }
        if (content & CODEPOINT_MASK) {
            return stringFromCodePoint(content & CODEPOINT_MASK)
        }
        return ''
    }

    proto.isProtected = function (index: number): number {
        return index < capacity(this) ? this._data[index * CELL_SIZE + CELL_BG] & PROTECTED : 0
    }

    proto.loadCell = function (index: number, cell: any): any {
        if (index >= capacity(this)) {
            cell.content = DEFAULT_BLANK_CONTENT
            cell.fg = 0
            cell.bg = 0
            return cell
        }
        const base = index * CELL_SIZE
        cell.content = this._data[base + CELL_CONTENT]
        cell.fg = this._data[base + CELL_FG]
        cell.bg = this._data[base + CELL_BG]
        if (cell.content & IS_COMBINED_MASK) {
            cell.combinedData = this._combined[index]
        }
        if (cell.bg & HAS_EXTENDED) {
            cell.extended = this._extendedAttrs[index]
        }
        return cell
    }

    proto.setCell = function (index: number, cell: any): void {
        const content = cell.content
        const fg = cell.fg
        const bg = cell.bg
        if (index >= capacity(this) && isDefaultBlank(content, fg, bg)) {
            return
        }
        ensureCapacity(this, index + 1)
        const base = index * CELL_SIZE
        if (content & IS_COMBINED_MASK) {
            this._combined[index] = cell.combinedData
        } else {
            deleteKey(this._combined, index)
        }
        if (bg & HAS_EXTENDED) {
            this._extendedAttrs[index] = cell.extended
        } else {
            deleteKey(this._extendedAttrs, index)
        }
        this._data[base + CELL_CONTENT] = content
        this._data[base + CELL_FG] = fg
        this._data[base + CELL_BG] = bg
    }

    proto.setCellFromCodepoint = function (index: number, codePoint: number, width: number, attrs: any): void {
        const content = codePoint | (width << WIDTH_SHIFT)
        const fg = attrs.fg
        const bg = attrs.bg
        if (index >= capacity(this) && isDefaultBlank(content, fg, bg)) {
            return
        }
        ensureCapacity(this, index + 1)
        const base = index * CELL_SIZE
        if (bg & HAS_EXTENDED) {
            this._extendedAttrs[index] = attrs.extended
        } else {
            deleteKey(this._extendedAttrs, index)
        }
        deleteKey(this._combined, index)
        this._data[base + CELL_CONTENT] = content
        this._data[base + CELL_FG] = fg
        this._data[base + CELL_BG] = bg
    }

    proto.addCodepointToCell = function (index: number, codePoint: number, width: number): void {
        ensureCapacity(this, index + 1)
        const base = index * CELL_SIZE
        let content = this._data[base + CELL_CONTENT]
        if (content & IS_COMBINED_MASK) {
            this._combined[index] += stringFromCodePoint(codePoint)
        } else {
            if (content & CODEPOINT_MASK) {
                this._combined[index] = stringFromCodePoint(content & CODEPOINT_MASK) + stringFromCodePoint(codePoint)
                content &= ~CODEPOINT_MASK
                content |= IS_COMBINED_MASK
            } else {
                content = codePoint | (1 << WIDTH_SHIFT)
            }
        }
        if (width) {
            content &= ~WIDTH_MASK
            content |= width << WIDTH_SHIFT
        }
        this._data[base + CELL_CONTENT] = content
    }

    proto.insertCells = function (pos: number, n: number, fillCellData: any): void {
        pos %= this.length
        if (pos && this.getWidth(pos - 1) === 2) {
            this.setCellFromCodepoint(pos - 1, 0, 1, fillCellData)
        }
        const fillDefault = isDefaultBlankCell(fillCellData)
        const cap = capacity(this)
        if (n < this.length - pos) {
            const cell = { content: 0, fg: 0, bg: 0, combinedData: '', extended: undefined }
            const maxI = Math.min(this.length - pos - n - 1, cap - 1 - pos)
            for (let i = maxI; i >= 0; --i) {
                this.setCell(pos + n + i, this.loadCell(pos + i, cell))
            }
            const clearCount = fillDefault ? Math.max(0, Math.min(n, cap - pos)) : n
            for (let i = 0; i < clearCount; ++i) {
                this.setCell(pos + i, fillCellData)
            }
        } else {
            const to = fillDefault ? Math.min(this.length, cap) : this.length
            for (let i = pos; i < to; ++i) {
                this.setCell(i, fillCellData)
            }
        }
        if (this.getWidth(this.length - 1) === 2) {
            this.setCellFromCodepoint(this.length - 1, 0, 1, fillCellData)
        }
    }

    proto.deleteCells = function (pos: number, n: number, fillCellData: any): void {
        pos %= this.length
        const fillDefault = isDefaultBlankCell(fillCellData)
        const cap = capacity(this)
        if (n < this.length - pos) {
            const cell = { content: 0, fg: 0, bg: 0, combinedData: '', extended: undefined }
            const maxI = Math.min(this.length - pos - n - 1, cap - 1 - pos)
            for (let i = 0; i <= maxI; ++i) {
                this.setCell(pos + i, this.loadCell(pos + n + i, cell))
            }
            const clearStart = this.length - n
            const to = fillDefault ? Math.min(this.length, cap) : this.length
            for (let i = clearStart; i < to; ++i) {
                this.setCell(i, fillCellData)
            }
        } else {
            const to = fillDefault ? Math.min(this.length, cap) : this.length
            for (let i = pos; i < to; ++i) {
                this.setCell(i, fillCellData)
            }
        }
        if (pos && this.getWidth(pos - 1) === 2) {
            this.setCellFromCodepoint(pos - 1, 0, 1, fillCellData)
        }
        if (this.getWidth(pos) === 0 && !this.hasContent(pos)) {
            this.setCellFromCodepoint(pos, 0, 1, fillCellData)
        }
    }

    proto.replaceCells = function (start: number, end: number, fillCellData: any, respectProtect = false): void {
        const fillDefault = isDefaultBlankCell(fillCellData)
        if (fillDefault && !respectProtect) {
            if (start && this.getWidth(start - 1) === 2) {
                this.setCellFromCodepoint(start - 1, 0, 1, fillCellData)
            }
            if (end < this.length && this.getWidth(end - 1) === 2) {
                this.setCellFromCodepoint(end, 0, 1, fillCellData)
            }
            const cap = capacity(this)
            const from = Math.max(0, start)
            const to = Math.min(end, this.length, cap)
            if (to > from) {
                const data: Uint32Array = this._data
                for (let i = from; i < to; i++) {
                    const base = i * CELL_SIZE
                    data[base + CELL_CONTENT] = DEFAULT_BLANK_CONTENT
                    data[base + CELL_FG] = 0
                    data[base + CELL_BG] = 0
                    clearCellMetadata(this, i)
                }
                if (to === cap) {
                    let newCap = cap
                    while (newCap > 0) {
                        const base = (newCap - 1) * CELL_SIZE
                        if (data[base + CELL_CONTENT] !== DEFAULT_BLANK_CONTENT ||
                            data[base + CELL_FG] !== 0 || data[base + CELL_BG] !== 0) {
                            break
                        }
                        newCap--
                    }
                    if (newCap < cap) {
                        this._data = data.slice(0, newCap * CELL_SIZE)
                    }
                }
            }
            return
        }

        if (respectProtect) {
            if (start && this.getWidth(start - 1) === 2 && !this.isProtected(start - 1)) {
                this.setCellFromCodepoint(start - 1, 0, 1, fillCellData)
            }
            if (end < this.length && this.getWidth(end - 1) === 2 && !this.isProtected(end)) {
                this.setCellFromCodepoint(end, 0, 1, fillCellData)
            }
            const limit = fillDefault ? Math.min(this.length, capacity(this)) : this.length
            while (start < end && start < limit) {
                if (!this.isProtected(start)) {
                    this.setCell(start, fillCellData)
                }
                start++
            }
            return
        }

        if (start && this.getWidth(start - 1) === 2) {
            this.setCellFromCodepoint(start - 1, 0, 1, fillCellData)
        }
        if (end < this.length && this.getWidth(end - 1) === 2) {
            this.setCellFromCodepoint(end, 0, 1, fillCellData)
        }
        while (start < end && start < this.length) {
            this.setCell(start++, fillCellData)
        }
    }

    proto.resize = function (cols: number, fillCellData: any): boolean {
        if (cols === this.length) {
            return this._data.length * 4 * 2 < this._data.buffer.byteLength
        }
        const cap = capacity(this)
        if (cols > this.length) {
            if (isDefaultBlankCell(fillCellData)) {
                this.length = cols
                return false
            }
            ensureCapacity(this, cols)
            for (let i = this.length; i < cols; ++i) {
                this.setCell(i, fillCellData)
            }
            this.length = cols
            return false
        }
        if (cap > cols) {
            this._data = this._data.slice(0, cols * CELL_SIZE)
        }
        for (const key of Object.keys(this._combined)) {
            const column = parseInt(key, 10)
            if (column >= cols) {
                deleteKey(this._combined, column)
            }
        }
        for (const key of Object.keys(this._extendedAttrs)) {
            const column = parseInt(key, 10)
            if (column >= cols) {
                deleteKey(this._extendedAttrs, column)
            }
        }
        this.length = cols
        return false
    }

    proto.cleanupMemory = function (): number {
        if (this._data.length * 4 < this._data.buffer.byteLength) {
            const data = new Uint32Array(this._data.length)
            data.set(this._data)
            this._data = data
            return 1
        }
        return 0
    }

    proto.fill = function (fillCellData: any, respectProtect = false): void {
        if (respectProtect) {
            const limit = isDefaultBlankCell(fillCellData) ? Math.min(this.length, capacity(this)) : this.length
            for (let i = 0; i < limit; ++i) {
                if (!this.isProtected(i)) {
                    this.setCell(i, fillCellData)
                }
            }
            return
        }
        this._combined = {}
        this._extendedAttrs = createExtendedAttrs(this)
        if (isDefaultBlankCell(fillCellData)) {
            this._data = new Uint32Array(0)
            return
        }
        const data = new Uint32Array(this.length * CELL_SIZE)
        const content = fillCellData.content
        const fg = fillCellData.fg
        const bg = fillCellData.bg
        for (let i = 0; i < this.length; ++i) {
            const base = i * CELL_SIZE
            data[base + CELL_CONTENT] = content
            data[base + CELL_FG] = fg
            data[base + CELL_BG] = bg
            if (content & IS_COMBINED_MASK) {
                this._combined[i] = fillCellData.combinedData
            }
            if (bg & HAS_EXTENDED) {
                this._extendedAttrs[i] = fillCellData.extended
            }
        }
        this._data = data
    }

    proto.copyFrom = function (line: any): void {
        this._data = new Uint32Array(line._data)
        this.length = line.length
        this._combined = {}
        for (const el in line._combined) {
            this._combined[el] = line._combined[el]
        }
        const attrs = createExtendedAttrs(this)
        for (const el in line._extendedAttrs) {
            attrs[el] = line._extendedAttrs[el]
        }
        this._extendedAttrs = attrs
        this.isWrapped = line.isWrapped
    }

    proto.clone = function (): any {
        const newLine = Object.create(proto)
        newLine._data = new Uint32Array(this._data)
        newLine.length = this.length
        newLine._combined = {}
        for (const el in this._combined) {
            newLine._combined[el] = this._combined[el]
        }
        const attrs = createExtendedAttrs(newLine)
        for (const el in this._extendedAttrs) {
            attrs[el] = this._extendedAttrs[el]
        }
        newLine._extendedAttrs = attrs
        newLine.isWrapped = this.isWrapped
        return newLine
    }

    proto.getTrimmedLength = function (): number {
        const cap = Math.min(this.length, capacity(this))
        for (let i = cap - 1; i >= 0; --i) {
            const content = this._data[i * CELL_SIZE + CELL_CONTENT]
            if (content & HAS_CONTENT_MASK) {
                return i + (content >> WIDTH_SHIFT)
            }
        }
        return 0
    }

    proto.getNoBgTrimmedLength = function (): number {
        const cap = Math.min(this.length, capacity(this))
        for (let i = cap - 1; i >= 0; --i) {
            const content = this._data[i * CELL_SIZE + CELL_CONTENT]
            if ((content & HAS_CONTENT_MASK) || (this._data[i * CELL_SIZE + CELL_BG] & CM_MASK)) {
                return i + (content >> WIDTH_SHIFT)
            }
        }
        return 0
    }

    proto.copyCellsFrom = function (src: any, srcCol: number, destCol: number, length: number, applyInReverse: boolean): void {
        const srcData: Uint32Array = src._data
        const srcCap = Math.floor(srcData.length / CELL_SIZE)
        const copyCell = (i: number): void => {
            const si = srcCol + i
            const di = destCol + i
            let content = DEFAULT_BLANK_CONTENT
            let fg = 0
            let bg = 0
            const sData = src === this ? this._data : srcData
            const sCap = src === this ? Math.floor(sData.length / CELL_SIZE) : srcCap
            if (si < sCap) {
                const sb = si * CELL_SIZE
                content = sData[sb + CELL_CONTENT]
                fg = sData[sb + CELL_FG]
                bg = sData[sb + CELL_BG]
            }
            if (di >= capacity(this)) {
                if (isDefaultBlank(content, fg, bg)) {
                    clearCellMetadata(this, di)
                    return
                }
                ensureCapacity(this, di + 1)
            }
            const db = di * CELL_SIZE
            this._data[db + CELL_CONTENT] = content
            this._data[db + CELL_FG] = fg
            this._data[db + CELL_BG] = bg
            if (content & IS_COMBINED_MASK) {
                this._combined[di] = src._combined[si]
            } else {
                deleteKey(this._combined, di)
            }
            if (bg & HAS_EXTENDED) {
                this._extendedAttrs[di] = src._extendedAttrs[si]
            } else {
                deleteKey(this._extendedAttrs, di)
            }
        }
        if (applyInReverse) {
            for (let cell = length - 1; cell >= 0; cell--) {
                copyCell(cell)
            }
        } else {
            for (let cell = 0; cell < length; cell++) {
                copyCell(cell)
            }
        }

        for (const key of Object.keys(src._combined)) {
            const column = parseInt(key, 10)
            if (column >= srcCol) {
                this._combined[column - srcCol + destCol] = src._combined[column]
            }
        }
    }

    proto.translateToString = function (trimRight?: boolean, startCol?: number, endCol?: number, outColumns?: number[]): string {
        let start = startCol ?? 0
        let end = endCol ?? this.length
        if (trimRight) {
            end = Math.min(end, this.getTrimmedLength())
        }
        if (outColumns) {
            outColumns.length = 0
        }
        const data: Uint32Array = this._data
        const cap = capacity(this)
        let result = ''
        while (start < end) {
            const content = start < cap ? data[start * CELL_SIZE + CELL_CONTENT] : DEFAULT_BLANK_CONTENT
            const cp = content & CODEPOINT_MASK
            const chars = (content & IS_COMBINED_MASK)
                ? this._combined[start]
                : (cp) ? stringFromCodePoint(cp) : ' '
            result += chars
            if (outColumns) {
                // eslint-disable-next-line @typescript-eslint/prefer-for-of
                for (let i = 0; i < chars.length; ++i) {
                    outColumns.push(start)
                }
            }
            start += (content >> WIDTH_SHIFT) || 1
        }
        if (outColumns) {
            outColumns.push(start)
        }
        return result
    }
}
