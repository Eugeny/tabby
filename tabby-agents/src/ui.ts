import * as path from 'path'
import { ApplicationRef, ComponentRef, EnvironmentInjector, Injectable, createComponent } from '@angular/core'
import { Subscription } from 'rxjs'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { ToastrService } from 'ngx-toastr'
import { AppService, ConfigService, ProfilesService, PromptModalComponent, SelectorOption, SelectorService, SplitTabComponent, TabsService } from 'tabby-core'
import { SettingsTabComponent } from 'tabby-settings'
import { AgentPane, AgentState, AgentTracker } from './tracker'
import { FileChange, filePatch, formatStat } from './git'
import { agentIcon } from './manifests'
import { ChangesTabComponent } from './changes'
import { ChangeView, sameFile } from './files'

export const LABELS: Record<AgentState, string> = { blocked: 'Needs input', done: 'Done', working: 'Working', idle: 'Idle' }
export const ORDER: AgentState[] = ['blocked', 'done', 'working', 'idle']
export const PANEL_WIDTH = 300
const AREA = 'app-root .content.main > .content'

/** Texts and actions shared by the toolbar, the picker and the side panel */
@Injectable({ providedIn: 'root' })
export class AgentsUI {
    private panel: ComponentRef<any>|null = null
    private placeSoon?: Subscription
    private areaObserver = new ResizeObserver(() => this.place())
    private observed: Element|null = null
    /** A stylesheet rule rather than an inline style: Tabby re-creates the terminal area on startup and layout changes */
    private areaStyle = Object.assign(document.createElement('style'), {
        textContent: `${AREA} { margin-right: ${PANEL_WIDTH}px !important; width: auto !important; min-width: 0 !important; }`,
    })

    constructor (
        private tracker: AgentTracker,
        private app: AppService,
        private config: ConfigService,
        private modal: NgbModal,
        private toastr: ToastrService,
        private profiles: ProfilesService,
        private tabs: TabsService,
        private selector: SelectorService,
        private appRef: ApplicationRef,
        private injector: EnvironmentInjector,
    ) { }

    /** Most urgent first, then oldest */
    sorted (): AgentPane[] {
        return this.tracker.agents.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || a.since - b.since)
    }

    count (state: AgentState): number {
        return this.tracker.agents.filter(p => p.state === state).length
    }

    /** e.g. "3 agents: 1 needs input, 2 working" */
    summary (): string {
        const total = this.tracker.agents.length
        const parts = ORDER.map(s => this.count(s) && `${this.count(s)} ${LABELS[s].toLowerCase()}`).filter(Boolean)
        return total ? `${total} agent${total === 1 ? '' : 's'}: ${parts.join(', ')}` : ''
    }

    color (p: AgentPane): string|undefined {
        return p.state === 'idle' ? undefined : this.config.store.agents.colors[p.state]
    }

    icon (p: AgentPane): string {
        return agentIcon(p.manifest!, this.color(p))
    }

    /** What the agent is doing: its current activity while busy, else its last reply, task or last seen activity */
    context (p: AgentPane): string|undefined {
        const text = p.state === 'working' || p.state === 'blocked'
            ? p.activity ?? p.task
            : p.summary ?? p.task ?? (p.activity && `last: ${p.activity}`)
        return text && (text.length > 90 ? text.slice(0, 89) + '…' : text)
    }

    /** Where the agent is: tab, pane, folder, last turn's changes, other agents in the repo */
    location (p: AgentPane, withFolder = true): string {
        const others = this.tracker.repoNeighbours(p).length
        const top = p.terminal.topmostParent ?? p.terminal
        const panes = top instanceof SplitTabComponent ? top.getAllTabs() : [p.terminal]
        const folder = p.repo?.repo?.root ?? p.cwd
        return [
            `Tab ${this.app.tabs.indexOf(top) + 1}`,
            panes.length > 1 && `pane ${panes.indexOf(p.terminal) + 1}/${panes.length}`,
            withFolder && folder && `${path.basename(folder)}/`,
            p.changes && formatStat(p.changes),
            others && `${others + 1} agents in this repo`,
        ].filter(Boolean).join(' · ')
    }

    /** Opens a changes view, or brings its open tab forward with the newer list */
    /** With a file: one reused tab with just that file's diff (the panel already lists the files). Without: the file list and diffs */
    openView (view: ChangeView, file?: FileChange): void {
        const listed = !file
        const open = this.viewTabs(view).find(t => t.listed === listed)
        open?.update(view, file)
        this.app.selectTab(open ?? this.app.openNewTabRaw({ type: ChangesTabComponent, inputs: { view, selected: file, listed } }))
    }

    turnKey (p: AgentPane): string {
        return `turn:${p.changes?.from}:${p.changes?.to}`
    }

    /** Whether this file is the one shown in the tab in front, for highlighting it in the panel */
    isShown (key: string, f: FileChange): boolean {
        const tab = this.app.activeTab
        return tab instanceof ChangesTabComponent && tab.view.key === key && sameFile(tab.selected, f)
    }

    /** Refreshes open tabs of a view without bringing them forward */
    refreshView (view: ChangeView): void {
        this.viewTabs(view).forEach(t => t.update(view))
    }

    private viewTabs (view: ChangeView): ChangesTabComponent[] {
        return this.app.tabs.filter((t): t is ChangesTabComponent => t instanceof ChangesTabComponent && t.view.key === view.key)
    }

    /** Opens the last turn's changes: the built-in file view, or the configured command in a split */
    async openChanges (p: AgentPane, file?: string): Promise<void> {
        const changes = p.changes!
        const { repo, from, to, list } = changes
        const custom = this.config.store.agents.reviewCommand
        if (!custom) {
            this.openView({
                key: this.turnKey(p),
                title: `Changes · ${p.manifest!.name}`,
                subtitle: `last turn · ${repo.name}${repo.branch ? ` (${repo.branch})` : ''}`,
                list,
                patch: f => filePatch(repo, from, to, f.path),
            }, list.find(f => f.path === file))
            return
        }
        // Windows PTYs need a full path; the shell resolves the command from PATH
        const [command, ...args] = process.platform === 'win32' ? ['cmd.exe', '/c', ...custom.split(' ')] : custom.split(' ')
        const profile = this.profiles.getConfigProxyForProfile({
            type: 'local',
            name: 'Changes',
            options: { command, args, cwd: changes.repo.root, env: {}, pauseAfterExit: true },
        } as any)
        const params = await this.profiles.newTabParametersForProfile(profile)
        const top = p.terminal.topmostParent
        if (params && top instanceof SplitTabComponent) {
            await top.addTab(this.tabs.create(params), p.terminal, 'r')
        } else if (params) {
            this.app.openNewTab(params)
        }
    }

    async broadcast (): Promise<void> {
        const targets = this.tracker.agents.filter(p => p.state === 'idle' || p.state === 'done')
        if (!targets.length) {
            this.toastr.info('No idle agents')
            return
        }
        const modal = this.modal.open(PromptModalComponent)
        modal.componentInstance.prompt = `Prompt for ${targets.length} idle agent(s)`
        const result = await modal.result.catch(() => null)
        if (result?.value) {
            targets.forEach(p => this.tracker.send(p, result.value))
        }
    }

    openSettings (): void {
        this.app.openNewTabRaw({ type: SettingsTabComponent, inputs: { activeTab: 'agents' } })
    }

    /** Searchable list of agents; picking one focuses its pane */
    async showPicker (): Promise<void> {
        const agents = this.sorted()
        const options: SelectorOption<void>[] = [
            ...agents.map(p => ({
                group: this.summary(),
                name: [`${p.manifest!.name} · ${LABELS[p.state]}`, this.context(p)].filter(Boolean).join(' — '),
                description: this.location(p),
                icon: this.icon(p),
                callback: () => this.tracker.focus(p),
            })),
            ...agents.filter(p => p.changes?.files).map(p => ({
                group: 'Changes',
                name: `Review ${p.manifest!.name}'s last turn`,
                description: this.location(p),
                icon: 'fas fa-code-compare',
                callback: () => void this.openChanges(p),
            })),
            { group: 'Actions', name: 'Toggle the agents panel', icon: 'fas fa-columns', callback: () => this.togglePanel() },
            { group: 'Actions', name: 'Jump to the next agent that needs you', icon: 'fas fa-forward', callback: () => this.tracker.nextAttention() },
            { group: 'Actions', name: 'Send a prompt to all idle agents', icon: 'fas fa-paper-plane', callback: () => void this.broadcast() },
            { group: 'Actions', name: 'Agent settings', icon: 'fas fa-cog', callback: () => this.openSettings() },
        ]
        await this.selector.show(agents.length ? 'Agents' : 'No agents running', options).catch(() => null)
    }

    get panelOpen (): boolean {
        return !!this.panel
    }

    /** Docks the side panel on the right and narrows the app next to it, so terminals resize instead of being covered */
    togglePanel (open = !this.panel): void {
        if (open === !!this.panel) {
            return
        }
        // Only the terminal area shrinks: the tab bar keeps its place so the window buttons stay reachable
        if (open) {
            // Imported lazily: the panel module imports this service
            const { AgentsPanelComponent } = require('./panel') // eslint-disable-line @typescript-eslint/no-var-requires
            this.panel = createComponent(AgentsPanelComponent, { environmentInjector: this.injector })
            this.appRef.attachView(this.panel.hostView)
            document.body.appendChild(this.panel.location.nativeElement)
            document.head.appendChild(this.areaStyle)
            window.addEventListener('resize', this.place)
            this.placeSoon = this.config.changed$.subscribe(() => setTimeout(this.place, 100))
        } else {
            this.areaStyle.remove()
            window.removeEventListener('resize', this.place)
            this.placeSoon?.unsubscribe()
            this.areaObserver.disconnect()
            this.observed = null
            this.appRef.detachView(this.panel!.hostView)
            this.panel!.destroy()
            this.panel = null
        }
        this.config.store.agents.panelOpen = open
        this.config.save()
        window.dispatchEvent(new Event('resize'))
    }

    /** Docks the panel right of the terminal area, wherever the tab bar is (top, bottom, left or right) */
    private place = (): void => {
        const area = document.querySelector(AREA)
        const el = this.panel?.location.nativeElement as HTMLElement|undefined
        if (!area || !el) {
            return
        }
        if (area !== this.observed) {
            this.areaObserver.disconnect()
            this.areaObserver.observe(area)
            this.observed = area
        }
        const box = area.getBoundingClientRect()
        Object.assign(el.style, { top: `${box.top}px`, height: `${box.height}px`, left: `${box.right}px`, right: 'auto' })
    }
}
