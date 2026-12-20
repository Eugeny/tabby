import * as path from 'path'
import { pathToFileURL } from 'url'
import { ChangeDetectorRef, Component, OnDestroy } from '@angular/core'
import { EMPTY, Subscription, auditTime, distinctUntilChanged, interval, map, merge, startWith, switchMap } from 'rxjs'
import { ToastrService } from 'ngx-toastr'
import { AppService, ConfigService, LogService, Logger, PlatformService, SplitTabComponent } from 'tabby-core'
import { BaseTerminalTabComponent } from 'tabby-terminal'
import { AgentTracker, terminalCwd } from './tracker'
import { FileChange, Repo, commit, discard, fetch, findRepo, push, pushRemote, stage, sync, unstage, workingChanges, workingPatch } from './git'
import { ChangeView, FILE_STYLES, letter, selection$ } from './files'
import { AgentsUI } from './ui'
import { watchRepo } from './watch'

interface RepoState {
    repo: Repo
    staged: FileChange[]
    changes: FileChange[]
    /** The branch's upstream ('' when it has none) and commits not pushed to it / not pulled from it */
    upstream: string
    ahead: number
    behind: number
    message: string
    busy: boolean
    error?: string
    collapsed?: boolean
    /** Files changed since the last `git status`, or never read yet */
    stale: boolean
    unwatch?: () => void
}

/** Shortest safety check interval allowed, whatever the setting says */
const MIN_POLL_SECONDS = 5
/** Longest the panel shows its loader while waiting for tabs to restore */
const LOADING_MAX_MS = 4000
/** Shortest time the loader stays up, so it reads as a loader rather than a flicker */
const LOADING_MIN_MS = 600

/** Source control for the active terminal's repository and every repository an agent works in: diff, stage and commit */
@Component({
    selector: 'agents-scm',
    template: `
        <ng-container *ngIf="!loading"><div *ngFor="let r of repos; trackBy: byRoot" class="repo">
            <div class="repo-head" (click)="r.collapsed = !r.collapsed">
                <i class="fas fa-fw" [class.fa-chevron-down]="!r.collapsed" [class.fa-chevron-right]="r.collapsed"></i>
                <b>{{ r.repo.name }}</b>
                <span class="muted"><i class="fas fa-code-branch"></i> {{ r.repo.branch || 'detached' }}</span>
                <span class="count" *ngIf="r.staged.length + r.changes.length">{{ r.staged.length + r.changes.length }}</span>
                <a class="sync" *ngIf="r.repo.branch" [class.disabled]="r.busy" (click)="$event.stopPropagation(); syncRepo(r)"
                    [title]="r.upstream ? 'Sync with ' + r.upstream + ': pull ' + r.behind + ' and push ' + r.ahead + ' commit(s)' : 'Publish ' + r.repo.branch">
                    <ng-container *ngIf="r.upstream">
                        <i class="fas fa-sync-alt" [class.fa-spin]="r.busy"></i>
                        <span *ngIf="r.behind">{{ r.behind }}↓</span>
                        <span *ngIf="r.ahead">{{ r.ahead }}↑</span>
                    </ng-container>
                    <ng-container *ngIf="!r.upstream"><i class="fas fa-cloud-upload-alt"></i> Publish</ng-container>
                </a>
            </div>
            <ng-container *ngIf="!r.collapsed">
                <textarea class="form-control form-control-sm" rows="2" placeholder="Message (Ctrl+Enter to commit)"
                    [(ngModel)]="r.message" (keydown.control.enter)="commit(r)" [disabled]="r.busy"></textarea>
                <button class="btn btn-sm btn-primary commit" *ngIf="!showSync(r)" (click)="commit(r)"
                    [disabled]="r.busy || !r.message.trim() || !(r.staged.length || r.changes.length)"
                    [title]="r.staged.length ? 'Commit the staged changes' : 'Stage all changes and commit them'">
                    <i class="fas fa-check"></i> {{ r.busy ? 'Working…' : r.staged.length ? 'Commit' : 'Commit all' }}
                </button>
                <button class="btn btn-sm btn-primary commit" *ngIf="showSync(r)" (click)="syncRepo(r, false)" [disabled]="r.busy"
                    [title]="r.upstream ? 'Sync with ' + r.upstream + ': pull ' + r.behind + ' and push ' + r.ahead + ' commit(s)' : 'Publish ' + r.repo.branch">
                    <ng-container *ngIf="r.upstream">
                        <i class="fas fa-sync-alt" [class.fa-spin]="r.busy"></i> {{ r.busy ? 'Syncing…' : 'Sync Changes' }}
                        <span *ngIf="r.behind">{{ r.behind }}↓</span>
                        <span *ngIf="r.ahead">{{ r.ahead }}↑</span>
                    </ng-container>
                    <ng-container *ngIf="!r.upstream"><i class="fas fa-cloud-upload-alt"></i> {{ r.busy ? 'Publishing…' : 'Publish Branch' }}</ng-container>
                </button>
                <div class="error" *ngIf="r.error">{{ r.error }}</div>
                <div class="muted none" *ngIf="!r.staged.length && !r.changes.length">No changes</div>
                <ng-container *ngFor="let section of [{ name: 'Staged changes', list: r.staged, staged: true }, { name: 'Changes', list: r.changes, staged: false }]">
                    <div class="section" *ngIf="section.list.length">
                        <span>{{ section.name }} <span class="muted">{{ section.list.length }}</span></span>
                        <span class="acts">
                            <a *ngIf="!section.staged" title="Discard all changes" (click)="discard(r, section.list)"><i class="fas fa-undo"></i></a>
                            <a [title]="section.staged ? 'Unstage all changes' : 'Stage all changes'" (click)="toggle(r, section.list, !section.staged)">
                                <i class="fas" [class.fa-minus]="section.staged" [class.fa-plus]="!section.staged"></i>
                            </a>
                        </span>
                    </div>
                    <div *ngFor="let f of section.list" class="file" [class.shown]="ui.isShown(key(r), f)" [title]="f.path" (click)="open(r, f)">
                        <span class="name" [ngClass]="'s-' + letter(f)">{{ base(f.path) }} <span class="dir">{{ dir(f.path) }}</span></span>
                        <span class="acts" (click)="$event.stopPropagation()">
                            <a *ngIf="f.status !== 'D'" title="Open file" (click)="openFile(r, f)"><i class="fas fa-file-alt"></i></a>
                            <a *ngIf="!f.staged" title="Discard changes" (click)="discard(r, [f])"><i class="fas fa-undo"></i></a>
                            <a [title]="f.staged ? 'Unstage changes' : 'Stage changes'" (click)="toggle(r, [f], !f.staged)">
                                <i class="fas" [class.fa-minus]="f.staged" [class.fa-plus]="!f.staged"></i>
                            </a>
                        </span>
                        <span class="add" *ngIf="f.added">+{{ f.added }}</span>
                        <span class="del" *ngIf="f.removed">−{{ f.removed }}</span>
                        <span class="letter" [ngClass]="'s-' + letter(f)" [title]="label(f)">{{ letter(f) }}</span>
                    </div>
                </ng-container>
            </ng-container>
        </div>
        <div class="loading" *ngIf="loading">
            <div class="loading-head"><i class="fas fa-circle-notch fa-spin"></i> Loading source control…</div>
            <div class="skeleton" style="width: 70%"></div>
            <div class="skeleton tall"></div>
            <div class="skeleton" style="width: 55%"></div>
            <div class="skeleton" style="width: 80%"></div>
        </div>
        </ng-container>
        <div class="muted none" *ngIf="!loading && !repos.length">Open a terminal inside a git repository to see its changes here.</div>
    `,
    styles: [`
        :host { display: block; }
        .muted { opacity: .6; }
        .repo { padding: 4px 0 8px; animation: fade-in .2s ease-out; }
        @keyframes fade-in { from { opacity: 0; transform: translateY(-2px); } to { opacity: 1; transform: none; } }
        .loading { padding: 8px 12px; animation: fade-in .2s ease-out; }
        .loading-head { font-size: 12px; opacity: .6; margin-bottom: 8px; display: flex; gap: 6px; align-items: center; }
        .skeleton { height: 10px; margin: 6px 0; border-radius: 4px; background: linear-gradient(90deg, rgba(128,128,128,.12) 25%, rgba(128,128,128,.28) 50%, rgba(128,128,128,.12) 75%); background-size: 200% 100%; animation: shimmer 1.2s linear infinite; }
        .skeleton.tall { height: 26px; }
        @keyframes shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
        .repo-head { display: flex; align-items: center; gap: 6px; padding: 4px 12px; cursor: pointer; white-space: nowrap; }
        .repo-head .muted { overflow: hidden; text-overflow: ellipsis; flex: 1; font-size: 12px; }
        .sync { flex: none; cursor: pointer; opacity: .75; font-size: 11px; color: var(--bs-body-color); display: inline-flex; gap: 4px; align-items: center; text-decoration: none; }
        .sync:hover { opacity: 1; }
        .sync.disabled { pointer-events: none; opacity: .4; }
        .count { background: rgba(128,128,128,.3); border-radius: 8px; padding: 0 6px; font-size: 11px; }
        textarea { margin: 4px 12px; width: calc(100% - 24px); resize: vertical; font-size: 12.5px; }
        .commit { margin: 0 12px 4px; width: calc(100% - 24px); }
        .error { margin: 2px 12px; color: #f85149; font-size: 12px; white-space: pre-wrap; }
        .none { padding: 4px 12px 4px 34px; font-size: 12px; }
        .section { display: flex; justify-content: space-between; padding: 6px 12px 2px 16px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
        .acts { display: flex; gap: 7px; flex: none; }
        .acts a { cursor: pointer; opacity: .5; font-size: 11px; color: var(--bs-body-color); } .acts a:hover { opacity: 1; }
        .file:hover .acts a, .section:hover .acts a { opacity: .85; }
        .file { display: flex; align-items: center; gap: 5px; padding: 2px 12px 2px 16px; cursor: pointer; white-space: nowrap; font-size: 12.5px; }
        .file:hover { background: rgba(128,128,128,.12); }
        .file.shown { background: rgba(56,139,253,.25); box-shadow: inset 2px 0 #388bfd; }
        .name { flex: 1; overflow: hidden; text-overflow: ellipsis; }
        .dir { opacity: .5; font-size: 11px; color: var(--bs-body-color); text-decoration: none; display: inline-block; }
    `, FILE_STYLES],
})
export class AgentsScmComponent implements OnDestroy {
    repos: RepoState[] = []
    /** True until the first look at the open tabs is done, so the panel never pops in from empty */
    loading = true
    private loadingSince = Date.now()
    letter = letter
    private states = new Map<string, RepoState>()
    private repoByCwd = new Map<string, Promise<Repo|null>>()
    private sub: Subscription
    private refreshing = false
    private again = false
    /** Kept while a non-terminal tab (such as a diff) is in front */
    private lastActive: Repo|null = null
    private log: Logger
    private giveUp?: ReturnType<typeof setTimeout>

    constructor (
        private config: ConfigService,
        public ui: AgentsUI,
        private tracker: AgentTracker,
        private app: AppService,
        private toastr: ToastrService,
        private platform: PlatformService,
        private cdr: ChangeDetectorRef,
        log: LogService,
    ) {
        this.log = log.create('agents-scm')
        void this.refresh()
        // Tabs may still be restoring at startup; stop showing the loader after a while regardless
        this.giveUp = setTimeout(() => {
            this.loading = false
            this.cdr.detectChanges()
        }, LOADING_MAX_MS)
        // Tabs and agents decide which repositories are listed; file watchers say when one changed
        this.sub = merge(tracker.changed$, app.activeTabChange$).pipe(auditTime(300)).subscribe(() => void this.refresh())
        // Safety net for changes a watcher can miss (network drives, WSL paths); interval from settings, 0 = off
        const poll$ = config.changed$.pipe(
            startWith(null),
            map(() => Number(config.store.agents.scmPollSeconds) || 0),
            distinctUntilChanged(),
            switchMap(s => s > 0 ? interval(Math.max(s, MIN_POLL_SECONDS) * 1000) : EMPTY),
        )
        this.sub.add(poll$.subscribe(() => {
            if (document.hasFocus()) {
                this.states.forEach(r => { r.stale = true })
                void this.refresh()
            }
        }))
        // Background fetch keeps the incoming count current; the watcher sees the updated refs and refreshes
        const fetch$ = config.changed$.pipe(
            startWith(null),
            map(() => Number(config.store.agents.autoFetchMinutes) || 0),
            distinctUntilChanged(),
            switchMap(m => m > 0 ? interval(Math.max(m, 1) * 60_000) : EMPTY),
        )
        this.sub.add(fetch$.subscribe(() => {
            if (document.hasFocus()) {
                this.repos.filter(r => r.upstream && !r.busy).forEach(r => fetch(r.repo).then(() => {
                    r.stale = true
                    void this.refresh()
                }, e => this.log.debug(`fetch failed in ${r.repo.root}:`, e)))
            }
        }))
        // The highlight follows the file shown in front right away, without waiting for git
        this.sub.add(merge(selection$, app.activeTabChange$).subscribe(() => this.cdr.detectChanges()))
    }

    ngOnDestroy (): void {
        this.sub.unsubscribe()
        clearTimeout(this.giveUp)
        this.states.forEach(r => r.unwatch?.())
    }

    key (r: RepoState): string {
        return `scm:${r.repo.root}`
    }

    byRoot (_: number, r: RepoState): string {
        return r.repo.root
    }

    base (file: string): string {
        return path.basename(file)
    }

    dir (file: string): string {
        return path.dirname(file) === '.' ? '' : path.dirname(file)
    }

    open (r: RepoState, f: FileChange): void {
        this.ui.openView(this.view(r), f)
    }

    async toggle (r: RepoState, files: FileChange[], toStage: boolean): Promise<void> {
        await this.run(r, () => (toStage ? stage : unstage)(r.repo, files.map(f => f.path)))
    }

    label (f: FileChange): string {
        const what = f.untracked ? 'Untracked' : { A: 'Added', M: 'Modified', D: 'Deleted', U: 'Conflict' }[f.status]
        return `${what}${f.staged ? ' · staged' : ''}`
    }

    openFile (r: RepoState, f: FileChange): void {
        void this.platform.openExternal(pathToFileURL(path.join(r.repo.root, f.path)).href)
    }

    /** Throws away unstaged changes after asking: tracked files go back to their staged or committed version, untracked files are deleted */
    async discard (r: RepoState, files: FileChange[]): Promise<void> {
        const what = files.length === 1 ? path.basename(files[0].path) : `${files.length} files`
        const untracked = files.filter(f => f.untracked).length
        const { response } = await this.platform.showMessageBox({
            type: 'warning',
            message: `Discard changes in ${what}?`,
            detail: untracked ? `${untracked} untracked file(s) will be deleted. This cannot be undone.` : 'This cannot be undone.',
            buttons: ['Discard', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
        })
        if (response === 0) {
            await this.run(r, () => discard(r.repo, files))
        }
    }

    /** Like VS Code: with nothing to commit, the primary button syncs a branch that is ahead/behind, or publishes one with no upstream */
    showSync (r: RepoState): boolean {
        if (!r.repo.branch || r.staged.length || r.changes.length) {
            return false
        }
        return r.upstream ? r.ahead + r.behind > 0 : true
    }

    async commit (r: RepoState): Promise<void> {
        const message = r.message.trim()
        if (!message || r.busy || !(r.staged.length || r.changes.length)) {
            return
        }
        const all = !r.staged.length
        const committed = await this.run(r, async () => {
            const id = await commit(r.repo, message, all)
            r.message = ''
            this.toastr.success(`${r.repo.name}: committed ${id}`)
        })
        const mode = this.config.store.agents.syncAfterCommit
        if (committed && mode !== 'never' && r.repo.branch) {
            await this.syncRepo(r, mode === 'ask', true)
        }
    }

    /**
     * Pulls from the branch's upstream and pushes to it (VS Code's Sync Changes),
     * or publishes a branch without one to origin (or the only remote); asks first when `confirm`.
     * `quiet`: after a commit, a repository with no remote is not an error.
     */
    async syncRepo (r: RepoState, confirm = true, quiet = false): Promise<void> {
        if (r.busy || !r.repo.branch) {
            return
        }
        const remote = r.upstream ? undefined : await pushRemote(r.repo).catch(() => null)
        if (!r.upstream && !remote) {
            if (quiet) {
                return
            }
            r.error = 'No remote to push to (add one with git remote add)'
            this.cdr.detectChanges()
            return
        }
        const target = r.upstream || `${remote}/${r.repo.branch}`
        if (confirm) {
            const { response } = await this.platform.showMessageBox({
                type: 'warning',
                message: r.upstream ? `Sync ${r.repo.branch} with ${target}?` : `Publish ${r.repo.branch} to ${target}?`,
                detail: r.upstream
                    ? `Pulls ${r.behind} and pushes ${r.ahead} commit(s) (counts as of the last fetch).`
                    : `${r.repo.branch} has no upstream yet; it will be pushed and track ${target}.`,
                buttons: [r.upstream ? 'Sync' : 'Publish', 'Not now'],
                defaultId: 0,
                cancelId: 1,
            })
            if (response !== 0) {
                return
            }
        }
        await this.run(r, async () => {
            await (remote ? push(r.repo, remote) : sync(r.repo))
            this.toastr.success(`${r.repo.name}: ${remote ? 'published' : 'synced'} ${r.repo.branch} with ${target}`)
        })
    }

    /** Runs a git action for a repository, shows its error inline and refreshes afterwards; false when it failed */
    private async run (r: RepoState, action: () => Promise<unknown>): Promise<boolean> {
        r.busy = true
        r.error = undefined
        this.cdr.detectChanges()
        let ok = true
        try {
            await action()
        } catch (e: any) {
            ok = false
            r.error = e.message
            this.log.warn(`${r.repo.root}:`, e)
        }
        r.busy = false
        r.stale = true
        await this.refresh()
        return ok
    }

    private view (r: RepoState): ChangeView {
        return {
            key: this.key(r),
            title: `Source control · ${r.repo.name}`,
            subtitle: `working tree${r.repo.branch ? ` · ${r.repo.branch}` : ''}`,
            list: [...r.staged, ...r.changes],
            patch: f => workingPatch(r.repo, f),
        }
    }

    /** The active terminal's repository first, then the agents' ones */
    private async currentRepos (): Promise<Repo[]> {
        const top = this.app.activeTab
        const focused = top instanceof SplitTabComponent ? top.getFocusedTab() : top
        if (focused instanceof BaseTerminalTabComponent) {
            const cwd = await terminalCwd(focused)
            this.lastActive = cwd ? await this.repoOf(cwd) : null
        }
        const repos = [this.lastActive, ...this.tracker.agents.map(p => p.repo?.repo)].filter((r): r is Repo => !!r)
        return repos.filter((r, i) => repos.findIndex(o => o.root === r.root) === i)
    }

    private async readStatus (state: RepoState): Promise<void> {
        const before = JSON.stringify([state.staged, state.changes])
        try {
            const { branch, upstream, ahead, behind, staged, changes } = await workingChanges(state.repo)
            Object.assign(state, { staged, changes, upstream, ahead, behind, repo: { ...state.repo, branch } })
        } catch (e: any) {
            state.error = e.message
            this.log.warn(`git status failed in ${state.repo.root}:`, e)
        }
        if (JSON.stringify([state.staged, state.changes]) !== before) {
            this.ui.refreshView(this.view(state))
        }
    }

    private repoOf (cwd: string): Promise<Repo|null> {
        const cached = this.repoByCwd.get(cwd) ?? findRepo(cwd)
        this.repoByCwd.set(cwd, cached)
        return cached
    }

    private async refresh (): Promise<void> {
        if (this.refreshing) {
            // Runs once more afterwards, so a stage or commit never ends with a list read before it
            this.again = true
            return
        }
        this.refreshing = true
        try {
            const repos = await this.currentRepos()
            // A repository not read before (a project just opened) shows the loader while its status is read
            if (repos.some(r => !this.states.has(r.root)) && !this.loading) {
                this.loading = true
                this.loadingSince = Date.now()
                this.cdr.detectChanges()
            }
            this.repos = await Promise.all(repos.map(async repo => {
                const state = this.states.get(repo.root) ?? { repo, staged: [], changes: [], upstream: '', ahead: 0, behind: 0, message: '', busy: false, stale: true }
                this.states.set(repo.root, state)
                state.unwatch ??= watchRepo(repo.root, repo.gitDir, () => {
                    state.stale = true
                    void this.refresh()
                }, e => this.log.warn(`Not watching ${repo.root}, falling back to a slow poll:`, e))
                if (state.stale && !state.busy) {
                    state.stale = false
                    await this.readStatus(state)
                }
                return state
            }))
            // Repositories no longer listed stop being watched (their message is kept)
            this.states.forEach(r => {
                if (!this.repos.includes(r)) {
                    r.unwatch?.()
                    r.unwatch = undefined
                    r.stale = true
                }
            })
            // Done loading once a tab exists to look at (at startup none may be restored yet)
            if (this.loading && this.app.tabs.length) {
                await new Promise(r => setTimeout(r, LOADING_MIN_MS - (Date.now() - this.loadingSince)))
                this.loading = false
            }
            this.cdr.detectChanges()
        } finally {
            this.refreshing = false
        }
        if (this.again) {
            this.again = false
            await this.refresh()
        }
    }
}
