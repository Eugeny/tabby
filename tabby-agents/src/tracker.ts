import * as path from 'path'
import { Injectable, NgZone } from '@angular/core'
import { Subject, filter, first, firstValueFrom, map, startWith, timeout as rxTimeout } from 'rxjs'
import { AppService, BaseTabComponent, ConfigService, HostWindowService, LogService, Logger, SplitTabComponent } from 'tabby-core'
import { BaseTerminalTabComponent } from 'tabby-terminal'
import { PTYInterface } from 'tabby-local'
import { AgentManifest, ICON_STYLE, MANIFESTS, TITLE_GLYPH, agentIcon, findManifest, isAgentIcon } from './manifests'
import { DiffStat, FileChange, Repo, fileChanges, findRepo, formatStat, snapshot, totals } from './git'
import { makeLauncherExecutable, newToken, serve, shellEnv, socketPath, tokenMatches } from './server'
import { AgentState, nextState, readScreen, shouldNotify, tabState, turnEnded, turnStarted } from './state'

export type { AgentState }

const SCAN_LINES = 15
const PROBE_INTERVAL = 4000
/** A screen-detected agent must look idle this long before it counts as finished (spinner gaps) */
const IDLE_GRACE = 1500

/** A terminal's folder. On Windows Tabby reports none while the shell is still where it started, so fall back to that */
export async function terminalCwd (terminal: BaseTerminalTabComponent<any>): Promise<string|null> {
    const session = terminal.session as any
    return await session?.getWorkingDirectory?.().catch(() => null) ?? session?.initialCWD ?? null
}

function processCwd (pid?: number): string|null {
    try {
        return pid ? (window as any).require('native-process-working-directory').getWorkingDirectoryFromPID(pid) : null
    } catch {
        return null
    }
}

export interface AgentPane {
    id: string
    terminal: BaseTerminalTabComponent<any>
    manifest: AgentManifest|null
    state: AgentState
    since: number
    /** Last prompt, current activity (tool call or question awaiting approval), first line of the last reply */
    task?: string
    activity?: string
    summary?: string
    /** Hooks report every transition, so screen heuristics are skipped */
    hooked: boolean
    probedAt: number
    top: BaseTabComponent|null
    savedIcon?: string|null
    idleTimer?: any
    probeTimer?: any
    /** The raw title still names the agent */
    titleMatch: boolean
    /** Title we set ourselves after stripping the agent's glyph */
    ownTitle?: string
    /** Agent process found by the probe; its folder beats the shell's (PowerShell never updates its own) */
    agentPid?: number
    /** Working directory reported by hooks (else asked from the shell) */
    cwd?: string
    repo?: { cwd: string, repo: Repo|null }
    /** Working tree snapshot taken when the current turn started */
    baseline?: Promise<{ repo: Repo, tree: string }|null>
    /** What the last turn changed, and the trees to review it */
    changes?: DiffStat & { repo: Repo, from: string, to: string, list: FileChange[] }
}

@Injectable({ providedIn: 'root' })
export class AgentTracker {
    readonly changed$ = new Subject<AgentPane>()
    readonly socket = socketPath()
    private log: Logger

    private panes = new Map<BaseTerminalTabComponent<any>, AgentPane>()
    /** Pane id and token given to each local shell, by PTY; a closed shell's token stops working with it */
    private envIds = new WeakMap<object, { id: string, token: string }>()
    private savedColors = new Map<BaseTabComponent, string|null>()
    private nextId = 1

    constructor (
        private app: AppService,
        private config: ConfigService,
        private zone: NgZone,
        private hostWindow: HostWindowService,
        pty: PTYInterface,
        log: LogService,
    ) {
        this.log = log.create('agents')
        ;(window as any).tabbyAgents = this // for devtools
        document.head.appendChild(Object.assign(document.createElement('style'), { textContent: ICON_STYLE }))
        this.patchSpawn(pty)
        makeLauncherExecutable()
        serve(this.socket, token => this.authenticate(token), (req, caller) => this.zone.run(() => this.handle(req, caller)), e => this.log.error('socket:', e))
            .catch(e => this.log.error('Could not start the agent socket; hooks and the CLI will not work:', e))
        hostWindow.windowFocused$.subscribe(() => this.panes.forEach(p => this.seen(p)))
        app.activeTabChange$.subscribe(() => this.panes.forEach(p => this.seen(p)))
        config.changed$.subscribe(() => this.applySettings())
        // Tabby restores icons and only starts a tab's terminal once it is opened, so sweep restored tabs too
        // (split panes are restored after their tab, hence the delayed pass)
        app.tabsChanged$.subscribe(() => this.clearStaleIcons())
        app.activeTabChange$.subscribe(() => this.clearStaleIcons())
        app.ready$.subscribe(() => setTimeout(() => this.clearStaleIcons(), 3000))
    }

    get agents (): AgentPane[] {
        return [...this.panes.values()].filter(p => p.manifest)
    }

    add (terminal: BaseTerminalTabComponent<any>): AgentPane {
        const pane: AgentPane = { id: `t${this.nextId++}`, terminal, manifest: null, state: 'idle', since: Date.now(), hooked: false, probedAt: 0, top: null, titleMatch: false }
        this.panes.set(terminal, pane)
        // Tabby saves tab icons across restarts: a logo from the last session is not the tab's own icon.
        // Restored tabs get their icon after this point, so check again once they are set up
        if (isAgentIcon(terminal.icon)) {
            terminal.icon = this.ownIcon(terminal)
        }
        return pane
    }

    remove (terminal: BaseTerminalTabComponent<any>): void {
        const p = this.panes.get(terminal)
        if (!p) {
            return
        }
        clearTimeout(p.idleTimer)
        clearTimeout(p.probeTimer)
        this.panes.delete(terminal)
        if (p.top) {
            this.decorate(p.top)
        }
        this.changed$.next(p)
    }

    /** Tracks whether the title names the agent and strips the agent's own glyph (the status dot replaces it) */
    onTitle (p: AgentPane, title: string): void {
        if (title === p.ownTitle) {
            return
        }
        p.titleMatch = !!(p.manifest ?? this.manifests.find(x => x.title?.test(title)))?.title?.test(title)
        this.scan(p)
        if (p.manifest && this.config.store.agents.cleanTitles && TITLE_GLYPH.test(title)) {
            p.ownTitle = title.replace(TITLE_GLYPH, '')
            p.terminal.setTitle(p.ownTitle)
        }
    }

    /** Reads the bottom of the screen; called (throttled) on output and title changes */
    scan (p: AgentPane, confirmIdle = false): void {
        if (!p.manifest) {
            // Local shells only trust screen text while a child process runs (see probe): leftovers outlive the agent
            const m = this.manifests.find(x => x.title?.test(p.terminal.title))
                ?? (this.isLocal(p) ? undefined : this.manifests.find(x => x.screen?.test(this.screenText(p))))
            if (!m) {
                void this.probe(p)
                return
            }
            this.attach(p, m)
        }
        void this.probe(p)
        const m = p.manifest
        if (p.hooked || !m?.working && !m?.blocked) {
            return
        }
        const text = this.screenText(p)
        const { state: next, activity } = readScreen(m, text, p.state, p.activity)
        p.activity = activity
        if (next === 'idle' && p.state === 'working' && !confirmIdle) {
            p.idleTimer ??= setTimeout(() => {
                p.idleTimer = undefined
                this.scan(p, true)
            }, IDLE_GRACE)
            return
        }
        clearTimeout(p.idleTimer)
        p.idleTimer = undefined
        this.update(p, next)
    }

    focus (p: AgentPane): void {
        const top = p.terminal.topmostParent ?? p.terminal
        this.app.selectTab(top)
        if (top instanceof SplitTabComponent) {
            top.focus(p.terminal)
        }
    }

    /** Blocked agents first, then finished ones, oldest first; skips the pane already in view */
    nextAttention (): void {
        const waiting = this.agents
            .filter(p => p.state === 'blocked' || p.state === 'done')
            .sort((a, b) => Number(a.state !== 'blocked') - Number(b.state !== 'blocked') || a.since - b.since)
        if (waiting.length) {
            this.focus(waiting.find(x => !this.inView(x)) ?? waiting[0])
        }
    }

    send (p: AgentPane, text: string): void {
        p.terminal.sendInput(`\x1b[200~${text}\x1b[201~`)
        setTimeout(() => p.terminal.sendInput('\r'), 150)
    }

    describe (p: AgentPane): any {
        const { changes } = p
        return {
            pane: this.localId(p), agent: p.manifest?.id ?? null, state: p.state, since: p.since, task: p.task, activity: p.activity, summary: p.summary, title: p.terminal.title, hooked: p.hooked,
            repo: p.repo?.repo?.root ?? null, changes: changes && { files: changes.files, added: changes.added, removed: changes.removed },
        }
    }

    private screenText (p: AgentPane): string {
        const xterm = (p.terminal.frontend as any)?.xterm
        if (!xterm) {
            return ''
        }
        const buf = xterm.buffer.active
        // TUIs draw around the cursor, which is not always at the bottom of the screen
        const cursor = buf.baseY + buf.cursorY
        let text = ''
        for (let y = Math.max(0, cursor - SCAN_LINES); y <= cursor + 4; y++) {
            text += (buf.getLine(y)?.translateToString(true) ?? '') + '\n'
        }
        return text
    }

    /**
     * Identifies agents by child process (local shells). Releases an agent once the shell has no children,
     * unless hooks own it or the title still names it (the PTY's resolved pid can be the agent itself)
     */
    private async probe (p: AgentPane): Promise<void> {
        const session = p.terminal.session as any
        if (!session?.getChildProcesses || Date.now() - p.probedAt < PROBE_INTERVAL) {
            return
        }
        p.probedAt = Date.now()
        const procs: { pid: number, command?: string }[] = await session.getChildProcesses().catch(() => [])
        const names = procs.map(x => path.basename(x.command ?? '').toLowerCase())
        const byProcess = this.manifests.find(x => names.some(n => x.process?.test(n)))
        const m = byProcess ?? (names.length && !p.manifest ? this.manifests.find(x => x.screen?.test(this.screenText(p))) : undefined)
        p.agentPid = byProcess ? procs[names.findIndex(n => byProcess.process!.test(n))].pid : p.agentPid
        this.zone.run(() => {
            if (m && m !== p.manifest && !p.hooked) {
                this.attach(p, m)
                this.scan(p)
            } else if (!names.length && p.manifest && !p.titleMatch) {
                this.release(p)
            }
        })
        // Quitting prints nothing afterwards, so keep checking while an agent is attached
        clearTimeout(p.probeTimer)
        if (p.manifest && this.panes.has(p.terminal)) {
            p.probeTimer = setTimeout(() => void this.probe(p), PROBE_INTERVAL)
        }
    }

    private attach (p: AgentPane, m: AgentManifest): void {
        p.manifest = m
        if (p.savedIcon === undefined) {
            p.savedIcon = isAgentIcon(p.terminal.icon) ? this.ownIcon(p.terminal) : p.terminal.icon
        }
        // Repository and worktree, for grouping in the panel
        void this.repoOf(p).then(() => this.changed$.next(p))
        this.redecorate(p)
        this.changed$.next(p)
    }

    /** Removes logos saved from a previous session from tabs and split panes that have no agent now */
    private clearStaleIcons (): void {
        for (const top of this.app.tabs) {
            const panes = top instanceof SplitTabComponent ? top.getAllTabs() : [top]
            for (const tab of [top, ...panes]) {
                const agent = tab instanceof BaseTerminalTabComponent ? this.panes.get(tab)?.manifest : panes.some(t => this.panes.get(t as any)?.manifest)
                if (!agent && isAgentIcon(tab.icon)) {
                    tab.icon = tab === top && top instanceof SplitTabComponent ? panes.map(t => this.ownIcon(t as any)).find(Boolean) ?? null : this.ownIcon(tab as any)
                }
            }
        }
    }

    /** The icon the tab would have without us: its profile's */
    private ownIcon (terminal: BaseTerminalTabComponent<any>): string|null {
        return (terminal as any).profile?.icon ?? null
    }

    private release (p: AgentPane): void {
        clearTimeout(p.idleTimer)
        clearTimeout(p.probeTimer)
        if (p.savedIcon !== undefined) {
            p.terminal.icon = p.savedIcon
            p.savedIcon = undefined
        }
        Object.assign(p, { manifest: null, hooked: false, state: 'idle', task: undefined, activity: undefined, summary: undefined, idleTimer: undefined, baseline: undefined, changes: undefined })
        this.redecorate(p)
        this.changed$.next(p)
    }

    private update (p: AgentPane, reported: AgentState): void {
        const inView = this.inView(p)
        const state = nextState(p.state, reported, inView)
        if (!state) {
            return
        }
        const prev = p.state
        p.state = state
        p.since = Date.now()
        this.redecorate(p)
        this.changed$.next(p)
        if (turnStarted(prev, state) && this.config.store.agents.trackChanges) {
            this.startTurn(p)
        }
        const notify = shouldNotify(state, inView) ? () => this.notify(p) : () => null
        if (turnEnded(prev, state)) {
            void this.endTurn(p).then(notify)
        } else {
            notify()
        }
    }

    /** Snapshots the working tree so the turn's own changes can be measured (one git add + write-tree on a temp index) */
    private startTurn (p: AgentPane): void {
        p.changes = undefined
        p.baseline = this.repoOf(p).then(repo => repo && snapshot(repo).then(tree => ({ repo, tree }))).catch(() => null)
    }

    private async endTurn (p: AgentPane): Promise<void> {
        const pending = p.baseline
        p.baseline = undefined
        const base = await pending?.catch(() => null)
        if (!base) {
            return
        }
        try {
            const to = await snapshot(base.repo)
            const list = await fileChanges(base.repo, base.tree, to)
            this.zone.run(() => {
                p.changes = { ...totals(list), list, repo: base.repo, from: base.tree, to }
                this.changed$.next(p)
            })
        } catch (e) {
            this.log.warn('Could not measure the turn\'s changes:', e)
        }
    }

    private async repoOf (p: AgentPane): Promise<Repo|null> {
        const cwd: string|null = p.cwd ?? processCwd(p.agentPid) ?? await terminalCwd(p.terminal)
        if (!cwd) {
            return null
        }
        const cached = p.repo
        if (cached?.cwd === cwd) {
            return cached.repo
        }
        const repo = await findRepo(cwd)
        p.repo = { cwd, repo }
        return repo
    }

    /** The pane's tab is the active one and the window has focus */
    private inView (p: AgentPane): boolean {
        return this.app.activeTab === (p.terminal.topmostParent ?? p.terminal) && document.hasFocus()
    }

    private isLocal (p: AgentPane): boolean {
        return !!(p.terminal.session as any)?.getChildProcesses
    }

    private get manifests (): AgentManifest[] {
        return MANIFESTS.filter(m => this.isEnabled(m))
    }

    private isEnabled (m: AgentManifest): boolean {
        return this.config.store.agents.enabled[m.id] !== false
    }

    /** Re-applies logos and colors after a settings change, releasing agents that were switched off */
    private applySettings (): void {
        for (const p of this.agents) {
            if (this.isEnabled(p.manifest!)) {
                this.redecorate(p)
            } else {
                this.release(p)
            }
        }
    }

    /** Other agents working in the same repository */
    repoNeighbours (p: AgentPane): AgentPane[] {
        const root = p.repo?.repo?.root
        return root ? this.agents.filter(a => a !== p && a.repo?.repo?.root === root) : []
    }

    private seen (p: AgentPane): void {
        if (p.state === 'done' && this.inView(p)) {
            p.state = 'idle'
            p.since = Date.now()
            this.redecorate(p)
            this.changed$.next(p)
        }
    }

    private notify (p: AgentPane): void {
        if (!this.config.store.agents.notifications) {
            return
        }
        const body = (p.state === 'blocked' ? [p.activity] : [p.summary, p.changes && formatStat(p.changes)]).filter(Boolean).join(' · ') || p.terminal.title
        const n = new Notification(`${p.manifest!.name} ${p.state === 'blocked' ? 'needs your input' : 'finished'}`, { body })
        n.onclick = () => this.zone.run(() => {
            this.hostWindow.bringToFront()
            this.focus(p)
        })
    }

    private redecorate (p: AgentPane): void {
        if (p.manifest && this.config.store.agents.showLogos) {
            p.terminal.icon = agentIcon(p.manifest, p.state === 'idle' ? undefined : this.config.store.agents.colors[p.state])
        } else if (p.savedIcon !== undefined) {
            p.terminal.icon = p.savedIcon
        }
        const top = p.terminal.topmostParent ?? p.terminal
        if (p.top && p.top !== top) {
            this.decorate(p.top)
        }
        p.top = top
        this.decorate(top)
    }

    /** Colors a tab by its most urgent agent, restoring the user's color afterwards */
    private decorate (top: BaseTabComponent): void {
        const states = this.agents.filter(a => a.top === top).map(a => a.state)
        const state = this.config.store.agents.decorateTabs ? tabState(states) : undefined
        if (state) {
            if (!this.savedColors.has(top)) {
                this.savedColors.set(top, top.color)
            }
            top.color = this.config.store.agents.colors[state]
        } else if (this.savedColors.has(top)) {
            top.color = this.savedColors.get(top)!
            this.savedColors.delete(top)
        }
    }

    /** Gives every local shell its pane id, the socket and a token of its own, so hooks and the CLI can address it, and puts the CLI on PATH */
    private patchSpawn (pty: PTYInterface): void {
        const spawn = pty.spawn.bind(pty)
        pty.spawn = async (command: string, args: string[], options: any) => {
            const id = `p${process.pid}-${this.nextId++}`
            const token = newToken()
            options.env = shellEnv(options.env ?? {}, { TABBY_AGENT_PANE: id, TABBY_AGENT_SOCK: this.socket, TABBY_AGENT_TOKEN: token })
            const proxy = await spawn(command, args, options)
            this.envIds.set(proxy, { id, token })
            return proxy
        }
    }

    private shellOf (p: AgentPane): { id: string, token: string }|undefined {
        return this.envIds.get((p.terminal.session as any)?.pty)
    }

    /** The id a local shell was given at spawn; remote (SSH, serial, telnet) panes have none, so the socket can't reach them */
    private localId (p: AgentPane): string|undefined {
        return this.shellOf(p)?.id
    }

    /** The open pane a token was issued to */
    private authenticate (token: unknown): string|undefined {
        for (const p of this.panes.values()) {
            const shell = this.shellOf(p)
            if (shell && tokenMatches(shell.token, token)) {
                return shell.id
            }
        }
        return undefined
    }

    /** Finds the caller's own pane. Another pane's id gets the same error as an unknown one */
    private find (id: unknown, needsAgent: boolean, caller: string): AgentPane {
        if (typeof id === 'string' && id === caller) {
            for (const p of this.panes.values()) {
                if (this.localId(p) === id && (p.manifest ?? !needsAgent)) {
                    return p
                }
            }
        }
        throw new Error(`no such pane: ${id}`)
    }

    private async handle (req: any, caller: string): Promise<any> {
        if (req.method === 'list') {
            return this.agents.filter(p => this.localId(p) === caller).map(p => this.describe(p))
        }
        // Reporting is how an agent attaches, so only that works on a pane without one
        const p = this.find(req.pane, req.method !== 'report', caller)
        switch (req.method) {
            case 'get':
                return this.describe(p)
            case 'report':
                if (req.state === 'end') {
                    this.release(p)
                } else {
                    const m = findManifest(req.agent)
                    if (!this.isEnabled(m)) {
                        return {}
                    }
                    if (p.manifest?.id !== m.id) {
                        this.attach(p, m)
                    }
                    p.hooked ||= !!req.full
                    p.cwd = req.cwd ?? p.cwd
                    for (const key of ['task', 'activity', 'summary'] as const) {
                        if (typeof req[key] === 'string') {
                            p[key] = req[key] || undefined
                        }
                    }
                    this.update(p, req.state)
                    this.changed$.next(p)
                }
                return {}
            case 'prompt':
                this.send(p, String(req.text))
                return {}
            case 'focus':
                this.hostWindow.bringToFront()
                this.focus(p)
                return {}
            case 'wait':
                return this.wait(p, req.until ?? ['idle', 'done', 'blocked'], req.timeout)
        }
        throw new Error(`unknown method: ${req.method}`)
    }

    private wait (p: AgentPane, until: AgentState[], timeout?: number): Promise<any> {
        const state$ = this.changed$.pipe(
            startWith(p),
            filter(x => x === p),
            map(() => {
                if (!this.panes.has(p.terminal)) {
                    throw new Error('pane closed')
                }
                return p.state
            }),
            first(s => until.includes(s)),
        )
        return firstValueFrom(timeout ? state$.pipe(rxTimeout(timeout)) : state$).then(() => this.describe(p))
    }
}
