import { Component, Injectable } from '@angular/core'
import { DomSanitizer, SafeHtml } from '@angular/platform-browser'
import { ToastrService } from 'ngx-toastr'
import { ConfigService } from 'tabby-core'
import { SettingsTabProvider } from 'tabby-settings'
import { MANIFESTS, agentIcon } from './manifests'
import { claudeHooksState, installClaudeHooks, removeClaudeHooks } from './hooks'

const OPTIONS = [
    { key: 'showLogos', title: 'Agent logos on tabs', description: 'Off by default. Replaces the tab icon with the agent logo and a status dot (red needs input, green done, amber working) and turns on Tabby\'s tab icons. Turning it off brings your icons back' },
    { key: 'decorateTabs', title: 'Color tabs by agent state', description: 'Off by default. The tab color follows the most urgent agent in it. Turning it off brings your colors back' },
    { key: 'trackChanges', title: 'Track code changes', description: 'Measure what each turn changed in its git repository (one snapshot per turn)' },
    { key: 'cleanTitles', title: 'Clean agent titles', description: 'Remove the symbol agents put in front of their title (the status dot replaces it)' },
]

/** Tabby hides tab icons unless "show profile icon" is on: turn it on for agent logos. Never touches it while logos are off */
export function syncTabIcons (config: ConfigService): void {
    const { agents, terminal } = config.store
    if (agents.showLogos && !terminal.showTabProfileIcon && !agents.tabIconsEnabled) {
        terminal.showTabProfileIcon = true
        agents.tabIconsEnabled = true
    }
}

/** The user turned logos off: undo what `syncTabIcons` turned on for them */
export function restoreTabIcons (config: ConfigService): void {
    const { agents, terminal } = config.store
    if (agents.tabIconsEnabled) {
        terminal.showTabProfileIcon = false
        agents.tabIconsEnabled = false
    }
}

@Component({
    template: `
        <h3>Display</h3>
        <div class="form-line" *ngFor="let o of options">
            <div class="header">
                <div class="title">{{ o.title }}</div>
                <div class="description">{{ o.description }}</div>
            </div>
            <toggle [(ngModel)]="config.store.agents[o.key]" (ngModelChange)="changed(o.key)"></toggle>
        </div>

        <h3 class="mt-4">Agents</h3>
        <div class="form-line" *ngFor="let m of manifests">
            <div class="header">
                <div class="title"><span [innerHTML]="m.icon"></span> {{ m.name }}</div>
            </div>
            <toggle [ngModel]="config.store.agents.enabled[m.id] !== false" (ngModelChange)="config.store.agents.enabled[m.id] = $event; config.save()"></toggle>
        </div>

        <h3 class="mt-4">Claude Code</h3>
        <div class="form-line">
            <div class="header">
                <div class="title">
                    Hooks
                    <span class="badge ms-2" [class.bg-success]="hooks === 'installed'" [class.bg-warning]="hooks === 'outdated'" [class.bg-secondary]="hooks === 'missing'">{{ HOOK_LABELS[hooks] }}</span>
                </div>
                <div class="description">Exact states and folders from Claude Code instead of reading the screen. Edits ~/.claude/settings.json and keeps a backup; restart running sessions afterwards.</div>
            </div>
            <button *ngIf="hooks !== 'installed'" class="btn btn-primary hooks-button" (click)="setHooks(true)">
                <i class="fas fa-fw fa-plug"></i>
                {{ hooks === 'outdated' ? 'Update' : 'Install' }}
            </button>
            <button *ngIf="hooks !== 'missing'" class="btn btn-outline-danger hooks-button" (click)="setHooks(false)">
                <i class="fas fa-fw fa-trash-alt"></i>
                Remove
            </button>
        </div>

        <h3 class="mt-4">Changes</h3>
        <div class="form-line">
            <div class="header">
                <div class="title">Review command</div>
                <div class="description">Runs for "Review changes" instead of the last turn's diff, e.g. lazygit</div>
            </div>
            <input class="form-control" placeholder="git diff of the last turn" [(ngModel)]="config.store.agents.reviewCommand" (ngModelChange)="config.save()">
        </div>
        <div class="form-line">
            <div class="header">
                <div class="title">Source control safety check</div>
                <div class="description">Seconds between extra checks of the panel's repositories while Tabby has focus. File changes already refresh the list instantly; this catches what a file watcher can miss (network drives, WSL). 0 turns it off, minimum 5.</div>
            </div>
            <input class="form-control" type="number" min="0" step="5" style="max-width: 100px" [(ngModel)]="config.store.agents.scmPollSeconds" (ngModelChange)="config.save()">
        </div>
        <div class="form-line">
            <div class="header">
                <div class="title">Sync after commit</div>
                <div class="description">What the source control panel does after a commit: sync pulls from the branch's upstream, then pushes to it (a branch without one is published). Uses your credential helper or SSH agent; it never prompts.</div>
            </div>
            <select class="form-control" style="max-width: 140px" [(ngModel)]="config.store.agents.syncAfterCommit" (ngModelChange)="config.save()">
                <option value="ask">Ask</option>
                <option value="always">Always sync</option>
                <option value="never">Never</option>
            </select>
        </div>
        <div class="form-line">
            <div class="header">
                <div class="title">Auto fetch</div>
                <div class="description">Minutes between background fetches of the panel's repositories while Tabby has focus, so the incoming (↓) count is current. 0 turns it off.</div>
            </div>
            <input class="form-control" type="number" min="0" style="max-width: 100px" [(ngModel)]="config.store.agents.autoFetchMinutes" (ngModelChange)="config.save()">
        </div>
    `,
    styles: [`
        .hooks-button { flex: none; min-width: 110px; margin-left: 16px; white-space: nowrap; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
        .badge { font-size: 11px; font-weight: 600; vertical-align: 1px; }
    `],
})
export class AgentsSettingsTabComponent {
    options = OPTIONS
    manifests: { id: string, name: string, icon: SafeHtml }[]
    hooks = claudeHooksState()
    HOOK_LABELS = { installed: 'Installed', outdated: 'Update available', missing: 'Not installed' }

    constructor (public config: ConfigService, private toastr: ToastrService, sanitizer: DomSanitizer) {
        this.manifests = MANIFESTS.map(m => ({ id: m.id, name: m.name, icon: sanitizer.bypassSecurityTrustHtml(agentIcon(m)) }))
    }

    changed (key: string): void {
        if (key === 'showLogos') {
            if (this.config.store.agents.showLogos) {
                syncTabIcons(this.config)
            } else {
                restoreTabIcons(this.config)
            }
        }
        this.config.save()
    }

    async setHooks (install: boolean): Promise<void> {
        try {
            if (install) {
                await installClaudeHooks()
            } else {
                removeClaudeHooks()
            }
            this.hooks = claudeHooksState()
            this.toastr.success(install ? 'Hooks installed. Restart running Claude Code sessions.' : 'Hooks removed')
        } catch (e: any) {
            this.toastr.error(e.message, 'Could not update Claude Code settings')
        }
    }
}

@Injectable()
export class AgentsSettingsTabProvider extends SettingsTabProvider {
    id = 'agents'
    icon = 'robot'
    title = 'Agents'

    getComponentType (): any {
        return AgentsSettingsTabComponent
    }
}
