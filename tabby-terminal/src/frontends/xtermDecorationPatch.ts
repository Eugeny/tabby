/**
 * Runtime workaround for xterm.js 6.0.0 decoration cleanup.
 *
 * Marker.dispose() sets `line = -1` before firing `onDispose`, so
 * DecorationService disposes dependent decorations and removes them from its
 * internal SortedList (sorted by `marker.line`) with the key -1. The binary
 * search cannot find the element among the non-negative keys, so disposed
 * decorations stay in the list forever. The out-of-order entries also break
 * the sorted invariant, which makes later deletes of live decorations fail as
 * well - those keep rendering and leave colored blocks on screen until the
 * tab is closed.
 *
 * xterm disposes markers by itself when lines are trimmed (scrollback),
 * erased (EL/ED) or deleted, so consumers cannot always dispose decorations
 * while their marker still has a valid line. The app builds against the
 * prebuilt @xterm/xterm bundle, so instead of patching minified sources we
 * patch the per-terminal SortedList instance here: when the key-based lookup
 * fails, fall back to an identity scan and reuse the list's own deferred
 * deletion bookkeeping.
 *
 * Everything is guarded, so if xterm changes its internals the patch
 * degrades to the stock behavior instead of throwing.
 */
interface DecorationSortedListLike {
    delete?: (value: unknown) => boolean
    __tabbyDeletePatched?: boolean
    _flushCleanupDeleted?: () => void
    _array?: unknown[]
    _deletedIndices?: number[]
    _flushDeletedTask?: { enqueue: (cb: () => void) => void }
    _flushDeleted?: () => void
}

interface DecorationServiceLike {
    _decorations?: DecorationSortedListLike
}

export function patchDecorationSortedList (decorationService?: DecorationServiceLike|null): void {
    const list = decorationService?._decorations
    if (!list || typeof list.delete !== 'function' || list.__tabbyDeletePatched) {
        return
    }

    const originalDelete: (value: unknown) => boolean = list.delete.bind(list)
    list.__tabbyDeletePatched = true
    list.delete = (value: unknown): boolean => {
        if (originalDelete(value)) {
            return true
        }

        // The key-based lookup failed - the decoration's marker is most likely
        // already disposed (line === -1) or the list order is corrupted. The
        // original delete() flushed pending insertions before searching, so an
        // identity scan of the live array finds the element. Flush pending
        // deletions first so the scanned index is valid.
        if (typeof list._flushCleanupDeleted === 'function') {
            list._flushCleanupDeleted()
        }
        const array: unknown[] | undefined = list._array
        if (!Array.isArray(array)) {
            return false
        }
        const index = array.indexOf(value)
        if (index === -1) {
            return false
        }

        const deletedIndices: number[] | undefined = list._deletedIndices
        const flushDeleted = list._flushDeleted
        if (!Array.isArray(deletedIndices) || !list._flushDeletedTask || typeof flushDeleted !== 'function') {
            return false
        }
        if (deletedIndices.length === 0) {
            list._flushDeletedTask.enqueue(() => flushDeleted.call(list))
        }
        deletedIndices.push(index)
        return true
    }
}
