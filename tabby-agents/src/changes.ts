import * as path from 'path'
import { Component, Injector, Input, OnInit } from '@angular/core'
import { Subject } from 'rxjs'
import { BaseTabComponent } from 'tabby-core'
import { FileChange, totals, formatStat } from './git'

interface DiffLine { kind: 'hunk'|'add'|'del'|'ctx', oldNo?: number, newNo?: number, text: string }

const MAX_LINES = 5000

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

/** Row styles shared by the panel and the changes tab: name and letter colored by status, deleted names struck through */
export const FILE_STYLES = `
    .s-U, .s-A { color: #73c991; } .s-M { color: #e2c08d; } .s-D { color: #e5534b; } .s-\\! { color: #c586c0; }
    .name.s-D { text-decoration: line-through; }
    .letter { width: 14px; flex: none; text-align: center; font-weight: 700; font-size: 11.5px; }
    .add { color: #3fb950; font-size: 11.5px; } .del { color: #f85149; font-size: 11.5px; }
`

export const sameFile = (a?: FileChange, b?: FileChange): boolean => !!a && !!b && a.path === b.path && !!a.staged === !!b.staged

/** Unified diff to rows with old/new line numbers */
function parsePatch (patch: string): DiffLine[] {
    const lines: DiffLine[] = []
    let oldNo = 0
    let newNo = 0
    let inHunk = false
    for (const text of patch.split('\n')) {
        const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text)
        if (hunk) {
            oldNo = +hunk[1]
            newNo = +hunk[2]
            inHunk = true
            lines.push({ kind: 'hunk', text })
        } else if (!inHunk || text.startsWith('\\')) {
            continue
        } else if (text.startsWith('+')) {
            lines.push({ kind: 'add', newNo: newNo++, text: text.slice(1) })
        } else if (text.startsWith('-')) {
            lines.push({ kind: 'del', oldNo: oldNo++, text: text.slice(1) })
        } else {
            lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: text.slice(1) })
        }
        if (lines.length >= MAX_LINES) {
            break
        }
    }
    return lines
}

/** A tab listing changed files (of an agent's turn or the working tree), with a colored diff of the selected one */
@Component({
    selector: 'agents-changes-tab',
    template: `
        <div class="files" *ngIf="listed">
            <div class="head">
                <div class="title">{{ view.title }}</div>
                <div class="muted">{{ stat }} · {{ view.subtitle }}</div>
            </div>
            <div class="muted empty" *ngIf="!view.list.length">No changes</div>
            <ng-container *ngFor="let f of view.list; let i = index">
                <div class="section muted" *ngIf="f.staged !== undefined && (i === 0 || view.list[i - 1].staged !== f.staged)">{{ f.staged ? 'Staged' : 'Changes' }}</div>
                <div class="file" [class.active]="isSelected(f)" (click)="select(f)" [title]="f.path">
                    <span class="name" [ngClass]="'s-' + letter(f)">{{ base(f.path) }} <span class="muted">{{ dir(f.path) }}</span></span>
                    <span class="add" *ngIf="f.added">+{{ f.added }}</span>
                    <span class="del" *ngIf="f.removed">−{{ f.removed }}</span>
                    <span class="letter" [ngClass]="'s-' + letter(f)" [title]="label(f)">{{ letter(f) }}</span>
                </div>
            </ng-container>
        </div>
        <div class="diff">
            <div class="path">{{ selected?.path }} <span class="muted" *ngIf="selected">{{ label(selected) }}{{ listed ? '' : ' · ' + view.subtitle }}</span></div>
            <div class="muted empty" *ngIf="!selected && !listed">No changes left in this file (committed or reverted)</div>
            <div class="muted empty" *ngIf="selected && !lines.length">{{ loading ? 'Loading…' : 'No text changes (binary or empty file)' }}</div>
            <div *ngFor="let l of lines" class="line" [ngClass]="l.kind">
                <span class="no">{{ l.oldNo }}</span><span class="no">{{ l.newNo }}</span><span class="code">{{ l.text }}</span>
            </div>
        </div>
    `,
    styles: [`
        :host { display: flex; flex: 1 1 auto; width: 100%; height: 100%; overflow: hidden; }
        .files { width: 300px; flex: none; overflow: auto; border-right: 1px solid rgba(128,128,128,.25); }
        .head { padding: 10px 12px; border-bottom: 1px solid rgba(128,128,128,.25); }
        .title { font-weight: 600; }
        .muted { opacity: .6; }
        .section { padding: 8px 12px 2px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
        .file { display: flex; align-items: center; gap: 6px; padding: 4px 12px; cursor: pointer; white-space: nowrap; }
        .file:hover { background: rgba(128,128,128,.12); }
        .file.active { background: rgba(56,139,253,.2); }
        .name { flex: 1; overflow: hidden; text-overflow: ellipsis; }
        .diff { flex: 1; overflow: auto; font-family: var(--bs-font-monospace, monospace); font-size: 12px; }
        .path { position: sticky; top: 0; padding: 8px 12px; background: var(--bs-body-bg); border-bottom: 1px solid rgba(128,128,128,.25); font-weight: 600; }
        .empty { padding: 12px; }
        .line { display: flex; white-space: pre; width: max-content; min-width: 100%; }
        .no { width: 48px; flex: none; text-align: right; padding-right: 8px; opacity: .45; user-select: none; }
        .code { padding-left: 8px; }
        .line.add { background: rgba(63,185,80,.16); } .line.add .code::before { content: '+'; margin-left: -8px; color: #3fb950; }
        .line.del { background: rgba(248,81,73,.16); } .line.del .code::before { content: '−'; margin-left: -8px; color: #f85149; }
        .line.hunk { color: #8b949e; background: rgba(56,139,253,.08); }
    `, FILE_STYLES],
})
export class ChangesTabComponent extends BaseTabComponent implements OnInit {
    @Input() view: ChangeView
    @Input() selected?: FileChange
    /** False for a single file's diff opened from the panel, which already lists the files */
    @Input() listed = true
    lines: DiffLine[] = []
    loading = false
    letter = letter

    // BaseTabComponent's constructor is protected
    constructor (injector: Injector) { super(injector) } // eslint-disable-line @typescript-eslint/no-useless-constructor

    get stat (): string {
        return formatStat(totals(this.view.list))
    }

    ngOnInit (): void {
        this.setTitle(this.view.title)
        void this.select(this.selected ?? this.view.list[0])
    }

    /** Shows a newer list (after staging or committing), keeping the selected file if it is still there */
    update (view: ChangeView, file?: FileChange): void {
        this.view = view
        const want = file ?? this.selected
        // A staged or unstaged file keeps its place; a single-file tab never jumps to another file
        const keep = this.view.list.find(f => sameFile(f, want)) ?? this.view.list.find(f => f.path === want?.path)
            ?? (this.listed ? this.view.list[0] : undefined)
        void this.select(keep, !file && sameFile(keep, this.selected))
    }

    isSelected (f: FileChange): boolean {
        return sameFile(f, this.selected)
    }

    label (f: FileChange): string {
        const what = f.untracked ? 'New file (untracked)' : { A: 'New file', M: 'Modified', D: 'Deleted', U: 'Conflict' }[f.status]
        return f.staged === undefined ? what : `${what} · ${f.staged ? 'staged' : 'not staged'}`
    }

    base (file: string): string {
        return path.basename(file)
    }

    dir (file: string): string {
        return path.dirname(file) === '.' ? '' : path.dirname(file)
    }

    /** Loads a file's diff; a quiet reload keeps the old lines on screen until the new ones arrive */
    async select (f?: FileChange, quiet = false): Promise<void> {
        this.selected = f
        selection$.next()
        if (!this.listed) {
            this.setTitle(f ? `Diff · ${path.basename(f.path)}` : this.view.title)
        }
        if (!f) {
            this.lines = []
            return
        }
        if (!quiet) {
            this.loading = true
            this.lines = []
        }
        const lines = parsePatch(await this.view.patch(f).catch(() => ''))
        if (this.selected === f) {
            this.lines = lines
            this.loading = false
        }
    }
}
