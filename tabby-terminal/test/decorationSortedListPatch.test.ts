import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { patchDecorationSortedList } from '../src/frontends/xtermDecorationPatch.ts'

/**
 * Regression test for the xterm.js 6.0.0 decoration leak that left colored
 * blocks on screen: Marker.dispose() sets line = -1 before firing onDispose,
 * so DecorationService deletes the decoration from its SortedList with the
 * dead key -1. The binary search cannot find it and the disposed decoration
 * stays in the list; the out-of-order entry then breaks deletes of live
 * decorations too.
 *
 * MockSortedList replicates the delete/search/flush logic of xterm's
 * common/SortedList.ts (deferred flushes made explicit), which is what the
 * patch has to cope with.
 */
interface MockDecoration {
    marker: { line: number }
}

class MockSortedList {
    _array: MockDecoration[] = []
    _insertedValues: MockDecoration[] = []
    _deletedIndices: number[] = []
    _isFlushingInserted = false
    _isFlushingDeleted = false
    private readonly _pendingFlushDeleted: Array<() => void> = []
    readonly _flushDeletedTask = {
        enqueue: (task: () => void) => { this._pendingFlushDeleted.push(task) },
    }

    constructor (private readonly _getKey: (value: MockDecoration) => number | undefined) {}

    insert (value: MockDecoration): void {
        this._flushCleanupInserted()
        this._insertedValues.push(value)
        // The real list defers this to an idle queue; flushing immediately
        // leaves the same state as the real list after its flush task runs.
        this._flushInserted()
    }

    delete (value: MockDecoration): boolean {
        this._flushCleanupInserted()
        if (this._array.length === 0) {
            return false
        }
        const key = this._getKey(value)
        if (key === undefined) {
            return false
        }
        const i = this._search(key)
        if (i === -1) {
            return false
        }
        if (this._getKey(this._array[i]) !== key) {
            return false
        }
        do {
            if (this._array[i] === value) {
                if (this._deletedIndices.length === 0) {
                    this._flushDeletedTask.enqueue(() => this._flushDeleted())
                }
                this._deletedIndices.push(i)
                return true
            }
        } while (++i < this._array.length && this._getKey(this._array[i]) === key)
        return false
    }

    _flushCleanupDeleted (): void {
        if (!this._isFlushingDeleted && this._deletedIndices.length > 0) {
            for (const task of this._pendingFlushDeleted.splice(0)) {
                task()
            }
        }
    }

    values (): IterableIterator<MockDecoration> {
        this._flushCleanupInserted()
        this._flushCleanupDeleted()
        return [...this._array].values()
    }

    private _flushInserted (): void {
        const sortedAddedValues = this._insertedValues.sort((a, b) => this._getKey(a) - this._getKey(b))
        let sortedAddedValuesIndex = 0
        let arrayIndex = 0

        const newArray = new Array(this._array.length + this._insertedValues.length)

        for (let newArrayIndex = 0; newArrayIndex < newArray.length; newArrayIndex++) {
            if (arrayIndex >= this._array.length || this._getKey(sortedAddedValues[sortedAddedValuesIndex]) <= this._getKey(this._array[arrayIndex])) {
                newArray[newArrayIndex] = sortedAddedValues[sortedAddedValuesIndex]
                sortedAddedValuesIndex++
            } else {
                newArray[newArrayIndex] = this._array[arrayIndex++]
            }
        }

        this._array = newArray
        this._insertedValues.length = 0
    }

    private _flushCleanupInserted (): void {
        // insert() flushes immediately in this mock, nothing is ever pending.
    }

    private _flushDeleted (): void {
        this._isFlushingDeleted = true
        const sortedDeletedIndices = this._deletedIndices.sort((a, b) => a - b)
        let sortedDeletedIndicesIndex = 0
        const newArray = new Array(this._array.length - sortedDeletedIndices.length)
        let newArrayIndex = 0
        for (let i = 0; i < this._array.length; i++) {
            if (sortedDeletedIndices[sortedDeletedIndicesIndex] === i) {
                sortedDeletedIndicesIndex++
            } else {
                newArray[newArrayIndex++] = this._array[i]
            }
        }
        this._array = newArray
        this._deletedIndices.length = 0
        this._isFlushingDeleted = false
    }

    private _search (key: number): number {
        let min = 0
        let max = this._array.length - 1
        while (max >= min) {
            let mid = (min + max) >> 1
            const midKey = this._getKey(this._array[mid])
            if (midKey > key) {
                max = mid - 1
            } else if (midKey < key) {
                min = mid + 1
            } else {
                // key in list, walk to lowest duplicate
                while (mid > 0 && this._getKey(this._array[mid - 1]) === key) {
                    mid--
                }
                return mid
            }
        }
        // key not in list, return closest min
        return min
    }
}

function createDecorations (list: MockSortedList, count: number): MockDecoration[] {
    const decorations: MockDecoration[] = []
    for (let i = 0; i < count; i++) {
        const decoration = { marker: { line: i } }
        list.insert(decoration)
        decorations.push(decoration)
    }
    return decorations
}

describe('patchDecorationSortedList', () => {
    it('stock SortedList keeps decorations whose marker was disposed first (the leak)', () => {
        const list = new MockSortedList(d => d.marker.line)
        const decorations = createDecorations(list, 200)
        assert.equal([...list.values()].length, 200)

        // xterm disposes markers by itself (scrollback trim, line erase, line
        // delete): Marker.dispose() sets line = -1 before DecorationService
        // deletes the decoration from the sorted list. Kill in reverse order:
        // a dying marker that is not the first element of the array cannot be
        // found by the binary search for key -1 (all earlier keys are >= 0),
        // so its decoration stays in the list - with the real-world mix of
        // trim/erase/delete only some disposals succeed, which is how the
        // "200 decorations, 144 left behind" symptom arises.
        for (let i = decorations.length - 1; i >= 0; i--) {
            decorations[i].marker.line = -1
            list.delete(decorations[i])
        }
        list._flushCleanupDeleted()

        assert.ok(list._array.length > 0, 'expected the stock list to leak disposed decorations')
    })

    it('patched SortedList removes every decoration whose marker was disposed', () => {
        const list = new MockSortedList(d => d.marker.line)
        patchDecorationSortedList({ _decorations: list })
        const decorations = createDecorations(list, 200)

        for (let i = decorations.length - 1; i >= 0; i--) {
            decorations[i].marker.line = -1
            assert.equal(list.delete(decorations[i]), true)
        }
        list._flushCleanupDeleted()

        assert.equal(list._array.length, 0)
    })

    it('patched SortedList still deletes live decorations through the stock path', () => {
        const list = new MockSortedList(d => d.marker.line)
        patchDecorationSortedList({ _decorations: list })
        const decorations = createDecorations(list, 10)

        for (const decoration of decorations) {
            // Decoration disposed while the marker is still alive: the key
            // lookup succeeds, the fallback must not interfere.
            assert.equal(list.delete(decoration), true)
        }
        list._flushCleanupDeleted()

        assert.equal(list._array.length, 0)
        assert.equal(list.delete({ marker: { line: 99 } }), false)
    })

    it('patch is a guarded no-op when xterm internals are missing', () => {
        patchDecorationSortedList(undefined)
        patchDecorationSortedList({})

        const stock: any = { delete: () => false }
        patchDecorationSortedList({ _decorations: stock })
        assert.equal(stock.delete({ marker: { line: 1 } }), false)

        const list = new MockSortedList(d => d.marker.line)
        patchDecorationSortedList({ _decorations: list })
        patchDecorationSortedList({ _decorations: list })
        const decoration = { marker: { line: 0 } }
        list.insert(decoration)
        assert.equal(list.delete(decoration), true)
    })
})