/* eslint-disable @typescript-eslint/no-extraneous-class */
import { CommonModule } from '@angular/common'
import { Injectable, NgModule } from '@angular/core'
import { FormsModule } from '@angular/forms'
import { auditTime } from 'rxjs'
import TabbyCorePlugin, { AppService, ConfigProvider, ConfigService, HotkeyDescription, HotkeyProvider, HotkeysService, ToolbarButton, ToolbarButtonProvider } from 'tabby-core'
import { SettingsTabProvider } from 'tabby-settings'
import { BaseTerminalTabComponent, TerminalDecorator } from 'tabby-terminal'
import { AgentTracker } from './tracker'
import { MANIFESTS, safeColor } from './manifests'
import { AgentsUI } from './ui'
import { ChangesTabComponent } from './changes'
import { AgentsPanelComponent } from './panel'
import { AgentsScmComponent } from './scm'
import { AgentsSettingsTabComponent, AgentsSettingsTabProvider, syncTabIcons } from './settings'

const SCAN_THROTTLE = 500
// fill="none" on each shape: Tabby's toolbar CSS fills the <svg> itself, which would turn the outline into a solid head
const ROBOT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect fill="none" x="4" y="8" width="16" height="11" rx="3"/><path fill="none" d="M12 4v4M2 13v2M22 13v2"/><circle cx="12" cy="3.5" r="1" fill="currentColor" stroke="none"/><circle cx="9.5" cy="13.5" r="1.4" fill="currentColor" stroke="none"/><circle cx="14.5" cy="13.5" r="1.4" fill="currentColor" stroke="none"/></svg>'
const COUNTER_CLASS = 'tabby-agents-counter'

@Injectable()
class AgentsConfigProvider extends ConfigProvider {
    defaults = {
        agents: {
            decorateTabs: false,
            showLogos: false,
            trackChanges: true,
            cleanTitles: true,
            reviewCommand: '',
            /** Source control safety check in seconds (the file watcher does the real work); 0 turns it off */
            scmPollSeconds: 30,
            /** After a commit in the source control panel: ask, always or never sync (pull, then push); never leaves it to the Sync button */
            syncAfterCommit: 'never',
            /** Minutes between background fetches of the panel's repositories, so the behind count is current; 0 turns it off */
            autoFetchMinutes: 3,
            tabIconsEnabled: false,
            panelOpen: false,
            enabled: Object.fromEntries(MANIFESTS.map(m => [m.id, true])),
            colors: { working: '#d29922', blocked: '#f85149', done: '#3fb950' },
        },
        hotkeys: {
            'agents-next-attention': ['Ctrl-Alt-A'],
            'agents-panel': ['Ctrl-Alt-P'],
            'agents-picker': ['Ctrl-Alt-L'],
        },
    }
}

@Injectable()
class AgentsHotkeyProvider extends HotkeyProvider {
    async provide (): Promise<HotkeyDescription[]> {
        return [
            { id: 'agents-next-attention', name: 'Jump to the next agent that needs attention' },
            { id: 'agents-panel', name: 'Toggle the agents panel' },
            { id: 'agents-picker', name: 'Search agents' },
        ]
    }
}

@Injectable()
class AgentDecorator extends TerminalDecorator {
    constructor (private tracker: AgentTracker) { super() }

    attach (terminal: BaseTerminalTabComponent<any>): void {
        const pane = this.tracker.add(terminal)
        const scan = () => this.tracker.scan(pane)
        this.subscribeUntilDetached(terminal, terminal.output$.pipe(auditTime(SCAN_THROTTLE)).subscribe(scan))
        this.subscribeUntilDetached(terminal, terminal.titleChange$.subscribe(title => this.tracker.onTitle(pane, title)))
        this.tracker.onTitle(pane, terminal.title)
        this.subscribeUntilDetached(terminal, terminal.focused$.subscribe(() => this.tracker.seen(pane)))
        if (terminal.frontend) {
            this.subscribeUntilDetached(terminal, terminal.frontend.title$.subscribe(title => this.tracker.onRawTitle(pane, title)))
        }
    }

    detach (terminal: BaseTerminalTabComponent<any>): void {
        this.tracker.remove(terminal)
        super.detach(terminal)
    }
}

@Injectable()
class AgentsToolbarProvider extends ToolbarButtonProvider {
    constructor (private tracker: AgentTracker, private ui: AgentsUI, private config: ConfigService) {
        super()
        // The toolbar renders its icons once, so the live counter is updated in place
        tracker.changed$.pipe(auditTime(250)).subscribe(() => this.updateCounter())
    }

    provide (): ToolbarButton[] {
        return [{
            icon: `<span style="display:inline-flex;align-items:center;gap:3px">${ROBOT_ICON}<span class="${COUNTER_CLASS}" style="font-size:11px;font-weight:600"></span></span>`,
            title: 'Agents',
            weight: 5,
            click: () => this.ui.togglePanel(),
        }]
    }

    /** Colored counts next to the toolbar icon (needs input, done, working), or a grey total when all are idle */
    private updateCounter (): void {
        const colors = this.config.store.agents.colors
        const html = (['blocked', 'done', 'working'] as const)
            .map(s => this.ui.count(s) ? `<span style="color:${safeColor(colors[s]) ?? 'inherit'}">${Number(this.ui.count(s))}</span>` : '')
            .filter(Boolean).join(' ') || (this.tracker.agents.length ? `<span style="opacity:.6">${Number(this.tracker.agents.length)}</span>` : '')
        document.querySelectorAll(`.${COUNTER_CLASS}`).forEach(el => { el.innerHTML = html })
    }
}

@NgModule({
    imports: [CommonModule, FormsModule, TabbyCorePlugin],
    declarations: [AgentsSettingsTabComponent, ChangesTabComponent, AgentsPanelComponent, AgentsScmComponent],
    providers: [
        { provide: SettingsTabProvider, useClass: AgentsSettingsTabProvider, multi: true },
        { provide: ConfigProvider, useClass: AgentsConfigProvider, multi: true },
        { provide: HotkeyProvider, useClass: AgentsHotkeyProvider, multi: true },
        { provide: TerminalDecorator, useClass: AgentDecorator, multi: true },
        { provide: ToolbarButtonProvider, useClass: AgentsToolbarProvider, multi: true },
    ],
})
export default class AgentsModule {
    constructor (tracker: AgentTracker, ui: AgentsUI, hotkeys: HotkeysService, config: ConfigService, app: AppService) {
        const actions: Partial<Record<string, () => void>> = {
            'agents-next-attention': () => tracker.nextAttention(),
            'agents-panel': () => ui.togglePanel(),
            'agents-picker': () => void ui.showPicker(),
        }
        hotkeys.hotkey$.subscribe(h => actions[h]?.())
        app.ready$.subscribe(() => config.store.agents.panelOpen && ui.togglePanel(true))
        config.ready$.subscribe(() => {
            syncTabIcons(config)
            config.save()
        })
    }
}

export { AgentTracker, AgentsUI }
