import { Component, Injectable } from '@angular/core'
import { DomSanitizer, SafeHtml } from '@angular/platform-browser'
import { ToastrService } from 'ngx-toastr'
import { ConfigService } from 'tabby-core'
import { SettingsTabProvider } from 'tabby-settings'
import { MANIFESTS, agentIcon } from './manifests'
import { claudeHooksInstalled, installClaudeHooks, removeClaudeHooks } from './hooks'

const OPTIONS = [
    { key: 'showLogos', title: 'Agent logos on tabs', description: 'Replace the tab icon with the agent logo and a status dot: red needs input, green done, amber working' },
    { key: 'decorateTabs', title: 'Color tabs by agent state', description: 'Tab color follows the most urgent agent in it' },
    { key: 'notifications', title: 'Notifications', description: 'When an agent needs input or finishes while you are looking elsewhere' },
    { key: 'trackChanges', title: 'Track code changes', description: 'Measure what each turn changed in its git repository (one snapshot per turn)' },
    { key: 'cleanTitles', title: 'Clean agent titles', description: 'Remove the symbol agents put in front of their title (the status dot replaces it)' },
]

/**
 * Tabby hides tab icons unless "show profile icon" is on: turn it on for agent logos,
 * and back off with them if it was the plugin that turned it on
 */
export function syncTabIcons (config: ConfigService): void {
    const { agents, terminal } = config.store
    if (agents.showLogos && !terminal.showTabProfileIcon && !agents.tabIconsEnabled) {
        terminal.showTabProfileIcon = true
        agents.tabIconsEnabled = true
    } else if (!agents.showLogos && agents.tabIconsEnabled) {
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
                <div class="title">Hooks {{ hooksInstalled ? 'installed' : 'not installed' }}</div>
                <div class="description">Exact states and folders from Claude Code instead of reading the screen. Edits ~/.claude/settings.json and keeps a backup; restart running sessions afterwards.</div>
            </div>
            <button class="btn btn-secondary" (click)="toggleHooks()">{{ hooksInstalled ? 'Remove' : 'Install' }}</button>
        </div>

        <h3 class="mt-4">Changes</h3>
        <div class="form-line">
            <div class="header">
                <div class="title">Review command</div>
                <div class="description">Runs for "Review changes" instead of the last turn's diff, e.g. lazygit</div>
            </div>
            <input class="form-control" placeholder="git diff of the last turn" [(ngModel)]="config.store.agents.reviewCommand" (ngModelChange)="config.save()">
        </div>
    `,
})
export class AgentsSettingsTabComponent {
    options = OPTIONS
    manifests: { id: string, name: string, icon: SafeHtml }[]
    hooksInstalled = claudeHooksInstalled()

    constructor (public config: ConfigService, private toastr: ToastrService, sanitizer: DomSanitizer) {
        this.manifests = MANIFESTS.map(m => ({ id: m.id, name: m.name, icon: sanitizer.bypassSecurityTrustHtml(agentIcon(m)) }))
    }

    changed (key: string): void {
        if (key === 'showLogos') {
            syncTabIcons(this.config)
        }
        this.config.save()
    }

    toggleHooks (): void {
        try {
            if (this.hooksInstalled) {
                removeClaudeHooks()
            } else {
                installClaudeHooks()
            }
            this.hooksInstalled = claudeHooksInstalled()
            this.toastr.success(this.hooksInstalled ? 'Hooks installed. Restart running Claude Code sessions.' : 'Hooks removed')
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
