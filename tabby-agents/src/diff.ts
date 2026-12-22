export interface DiffLine { kind: 'hunk'|'add'|'del'|'ctx', oldNo?: number, newNo?: number, text: string }

export const MAX_DIFF_LINES = 5000

/**
 * A single-file unified diff as rows with old/new line numbers. Headers before the first hunk are dropped;
 * very large diffs stop at `max` rows, and `truncated` says so.
 */
export function parsePatch (patch: string, max = MAX_DIFF_LINES): { lines: DiffLine[], truncated: boolean } {
    const lines: DiffLine[] = []
    let oldNo = 0
    let newNo = 0
    let inHunk = false
    for (const raw of patch.split('\n')) {
        if (lines.length >= max) {
            return { lines, truncated: true }
        }
        const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text)
        if (hunk) {
            oldNo = +hunk[1]
            newNo = +hunk[2]
            inHunk = true
            lines.push({ kind: 'hunk', text })
        } else if (text.startsWith('diff --git ')) {
            inHunk = false
        } else if (!inHunk || text.startsWith('\\')) {
            // File headers, or "\ No newline at end of file"
        } else if (text.startsWith('+')) {
            lines.push({ kind: 'add', newNo: newNo++, text: text.slice(1) })
        } else if (text.startsWith('-')) {
            lines.push({ kind: 'del', oldNo: oldNo++, text: text.slice(1) })
        } else if (text.startsWith(' ')) {
            lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: text.slice(1) })
        }
    }
    return { lines, truncated: false }
}
