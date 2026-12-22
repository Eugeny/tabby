import { Subject } from 'rxjs'
import { FileChange } from './git'

/** What a changes tab shows: a list of files and how to get each one's diff */
export interface ChangeView {
    /** Identifies the view, so opening the same one again reuses its tab */
    key: string
    title: string
    subtitle: string
    list: FileChange[]
    patch: (f: FileChange) => Promise<string>
}

/** Fires when a changes tab shows another file, so the panel can highlight it */
export const selection$ = new Subject<void>()

/** VS Code's letters: U untracked, A added, M modified, D deleted, ! conflict */
export function letter (f: FileChange): string {
    return f.untracked ? 'U' : f.status === 'U' ? '!' : f.status
}

export function describeChange (f: FileChange): string {
    const what = f.untracked ? 'New file (untracked)' : { A: 'New file', M: 'Modified', D: 'Deleted', U: 'Conflict' }[f.status]
    return f.staged === undefined ? what : `${what} · ${f.staged ? 'staged' : 'not staged'}`
}

/** The same file in the same list (a partly staged file is in both the staged and the unstaged list) */
export function sameFile (a?: FileChange, b?: FileChange): boolean {
    return !!a && !!b && a.path === b.path && !!a.staged === !!b.staged
}

/** Row styles shared by the panel and the changes tab: name and letter colored by status, deleted names struck through */
/** Status colors mixed with the inherited text color, so they stay readable on light and dark themes */
const tint = (c: string): string => `color-mix(in srgb, ${c} 60%, currentColor)`

export const FILE_STYLES = `
    .s-U, .s-A { color: ${tint('#73c991')}; } .s-M { color: ${tint('#e2c08d')}; } .s-D { color: ${tint('#e5534b')}; } .s-\\! { color: ${tint('#c586c0')}; }
    .name.s-D { text-decoration: line-through; }
    .letter { width: 14px; flex: none; text-align: center; font-weight: 700; font-size: 11.5px; }
    .add { color: ${tint('#3fb950')}; font-size: 11.5px; } .del { color: ${tint('#f85149')}; font-size: 11.5px; }
`
