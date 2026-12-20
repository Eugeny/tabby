import * as path from 'path'
import { ChangeDetectorRef, Component, OnDestroy } from '@angular/core'
import { DomSanitizer, SafeHtml } from '@angular/platform-browser'
import { Subscription, auditTime, merge } from 'rxjs'
import { AppService } from 'tabby-core'
import { AgentPane, AgentTracker } from './tracker'
import { FileChange } from './git'
import { AgentsUI, LABELS, PANEL_WIDTH } from './ui'
import { FILE_STYLES, letter, selection$ } from './changes'

const MAX_FILES = 8

interface AgentRow { p: AgentPane, icon: SafeHtml, color?: string, state: string, context?: string, location: string, files: FileChange[], more: number }
interface Group { name: string, worktrees: { label: string, agents: AgentRow[] }[] }

/** Right-hand panel: agents grouped by repository and worktree, with their state, context and changed files */
@Component({
    selector: 'agents-panel',
    template: `
        <div class="head">
            <span class="title">Agents</span>
            <span class="actions">
                <a title="Search agents" (click)="ui.showPicker()"><i class="fas fa-search"></i></a>
                <a title="Jump to the next agent that needs you" (click)="tracker.nextAttention()"><i class="fas fa-forward"></i></a>
                <a title="Send a prompt to all idle agents" (click)="ui.broadcast()"><i class="fas fa-paper-plane"></i></a>
                <a title="Agent settings" (click)="ui.openSettings()"><i class="fas fa-cog"></i></a>
                <a title="Close" (click)="ui.togglePanel(false)"><i class="fas fa-times"></i></a>
            </span>
        </div>
        <div class="summary muted">{{ summary || 'No agents running' }}</div>
        <div class="body">
            <div class="section-head" (click)="showAgents = !showAgents">
                <i class="fas fa-fw" [class.fa-chevron-down]="showAgents" [class.fa-chevron-right]="!showAgents"></i> Agents
            </div>
            <ng-container *ngIf="showAgents">
            <div *ngFor="let g of groups" class="group">
                <div class="repo"><i class="fas fa-folder"></i> {{ g.name }}</div>
                <div *ngFor="let w of g.worktrees">
                    <div class="worktree" *ngIf="w.label"><i class="fas fa-code-branch"></i> {{ w.label }}</div>
                    <div *ngFor="let a of w.agents" class="agent" [class.blocked]="a.p.state === 'blocked'" (click)="tracker.focus(a.p)">
                        <span class="icon" [innerHTML]="a.icon"></span>
                        <div class="text">
                            <div><b>{{ a.p.manifest?.name }}</b> <span class="state" [style.color]="a.color">{{ a.state }}</span></div>
                            <div class="context" *ngIf="a.context">{{ a.context }}</div>
                            <div class="muted small">{{ a.location }}</div>
                            <div *ngFor="let f of a.files" class="file" [class.shown]="ui.isShown(ui.turnKey(a.p), f)" [title]="f.path" (click)="$event.stopPropagation(); ui.openChanges(a.p, f.path)">
                                <span class="name" [ngClass]="'s-' + letter(f)">{{ base(f.path) }}</span>
                                <span class="add" *ngIf="f.added">+{{ f.added }}</span>
                                <span class="del" *ngIf="f.removed">−{{ f.removed }}</span>
                                <span class="letter" [ngClass]="'s-' + letter(f)">{{ letter(f) }}</span>
                            </div>
                            <a class="small" *ngIf="a.more" (click)="$event.stopPropagation(); ui.openChanges(a.p)">and {{ a.more }} more files…</a>
                        </div>
                    </div>
                </div>
            </div>
            <div class="muted empty" *ngIf="!groups.length">Start Claude Code, Codex or another agent in any tab and it shows up here.</div>
            </ng-container>
            <div class="section-head" (click)="showScm = !showScm">
                <i class="fas fa-fw" [class.fa-chevron-down]="showScm" [class.fa-chevron-right]="!showScm"></i> Source control
            </div>
            <agents-scm *ngIf="showScm"></agents-scm>
        </div>
    `,
    styles: [`
        :host { position: fixed; top: 38px; right: 0; height: calc(100% - 38px); width: ${PANEL_WIDTH}px; z-index: 10; display: flex; flex-direction: column;
            background: var(--bs-body-bg); color: var(--bs-body-color); border-left: 1px solid rgba(128,128,128,.25); font-size: 13px; }
        .head { display: flex; align-items: center; padding: 10px 12px 2px; }
        .title { font-weight: 600; flex: 1; }
        .actions a { margin-left: 10px; cursor: pointer; opacity: .7; } .actions a:hover { opacity: 1; }
        .summary { padding: 0 12px 8px; border-bottom: 1px solid rgba(128,128,128,.25); }
        .body { flex: 1; overflow: auto; padding-bottom: 12px; }
        .muted { opacity: .6; } .small { font-size: 11.5px; }
        .repo { padding: 10px 12px 4px; font-weight: 600; opacity: .85; }
        .worktree { padding: 2px 12px 2px 24px; opacity: .7; font-size: 12px; }
        .agent { display: flex; gap: 8px; padding: 6px 12px 6px 24px; cursor: pointer; border-left: 2px solid transparent; }
        .agent:hover { background: rgba(128,128,128,.12); }
        .agent.blocked { border-left-color: #f85149; }
        .icon { flex: none; display: flex; align-items: center; height: 19px; }
        .text { flex: 1; min-width: 0; }
        .state { font-size: 12px; margin-left: 6px; }
        .context { overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
        .file { display: flex; align-items: center; gap: 5px; padding: 1px 4px; margin-left: -4px; border-radius: 3px; white-space: nowrap; }
        .file:hover { background: rgba(56,139,253,.2); }
        .file.shown { background: rgba(56,139,253,.3); box-shadow: inset 2px 0 #388bfd; }
        .name { flex: 1; overflow: hidden; text-overflow: ellipsis; }
        .empty { padding: 8px 12px 12px; }
        .section-head { padding: 8px 8px 4px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; opacity: .75; cursor: pointer;
            border-top: 1px solid rgba(128,128,128,.2); }
        .section-head:first-child { border-top: none; }
        a { cursor: pointer; }
    `, FILE_STYLES],
})
export class AgentsPanelComponent implements OnDestroy {
    groups: Group[] = []
    showAgents = true
    letter = letter
    showScm = true
    summary = ''
    private sub: Subscription

    constructor (
        public ui: AgentsUI,
        public tracker: AgentTracker,
        app: AppService,
        private sanitizer: DomSanitizer,
        private cdr: ChangeDetectorRef,
    ) {
        this.refresh(false)
        this.sub = merge(tracker.changed$, app.tabsChanged$).pipe(auditTime(150)).subscribe(() => this.refresh())
        this.sub.add(merge(selection$, app.activeTabChange$).subscribe(() => this.cdr.detectChanges()))
    }

    base (file: string): string {
        return path.basename(file)
    }

    ngOnDestroy (): void {
        this.sub.unsubscribe()
    }

    /** Rebuilds the view model once per burst of changes instead of on every change detection */
    private refresh (redraw = true): void {
        const groups = new Map<string, Map<string, AgentRow[]>>()
        for (const p of this.ui.sorted()) {
            const repo = p.repo?.repo
            const group = repo?.name ?? 'Not in a git repository'
            const worktree = repo ? `${path.basename(repo.root)}${repo.branch ? ` · ${repo.branch}` : ''}` : ''
            const files = p.changes?.list ?? []
            const rows = groups.get(group) ?? new Map<string, AgentRow[]>()
            groups.set(group, rows)
            rows.set(worktree, [...rows.get(worktree) ?? [], {
                p,
                icon: this.sanitizer.bypassSecurityTrustHtml(this.ui.icon(p)),
                color: this.ui.color(p),
                state: LABELS[p.state],
                context: this.ui.context(p),
                location: this.ui.location(p, !repo),
                files: files.slice(0, MAX_FILES),
                more: Math.max(0, files.length - MAX_FILES),
            }])
        }
        this.groups = [...groups].map(([name, worktrees]) => ({ name, worktrees: [...worktrees].map(([label, agents]) => ({ label, agents })) }))
        this.summary = this.ui.summary()
        if (redraw) {
            this.cdr.detectChanges()
        }
    }
}
