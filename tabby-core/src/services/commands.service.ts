import { Inject, Injectable, Optional } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { Command, CommandContext, CommandLocation, CommandProvider, MenuItemOptions, SplitTabComponent, TabContextMenuItemProvider, ToolbarButton, ToolbarButtonProvider } from '../api'
import { AppService } from './app.service'
import { ConfigService } from './config.service'
import { HotkeysService } from './hotkeys.service'
import { SelectorService } from './selector.service'
import { firstBy } from 'thenby'
import { getContextMenuItemID } from '../api/contextMenuItemProvider'
import { applyContextMenuOrder, filterContextMenuItems } from '../utils'

const UNCLAIMED_HOTKEY_RECHECK_INTERVAL = 1000

@Injectable({ providedIn: 'root' })
export class CommandService {
    private lastCommand = Promise.resolve()
    private showingSelector = false
    private hotkeyProviders = new Map<string, Set<CommandProvider>>()
    private unclaimedHotkeys = new Map<string, number>()

    constructor (
        private selector: SelectorService,
        private config: ConfigService,
        private app: AppService,
        private translate: TranslateService,
        @Optional() @Inject(TabContextMenuItemProvider) protected contextMenuProviders: TabContextMenuItemProvider[]|null,
        @Optional() @Inject(ToolbarButtonProvider) private toolbarButtonProviders: ToolbarButtonProvider[],
        @Inject(CommandProvider) private commandProviders: CommandProvider[],
        hotkeys: HotkeysService,
    ) {
        this.contextMenuProviders?.sort((a, b) => a.weight - b.weight)
        hotkeys.hotkey$.subscribe(hotkey => {
            this.runHotkey(hotkey).catch(error => console.error(`Hotkey ${hotkey} failed:`, error))
        })
    }

    async getCommands (context: CommandContext): Promise<Command[]> {
        let buttons: ToolbarButton[] = []
        this.config.enabledServices(this.toolbarButtonProviders).forEach(provider => {
            buttons = buttons.concat(provider.provide())
        })
        buttons = buttons
            .sort((a: ToolbarButton, b: ToolbarButton) => (a.weight ?? 0) - (b.weight ?? 0))

        const legacyItems: Command[] = []
        if (context.tab) {
            const menus: [boolean, CommandLocation][] = [[false, CommandLocation.TabBodyMenu], [true, CommandLocation.TabHeaderMenu]]
            for (const [tabHeader, location] of menus) {
                const sections = await Promise.all(this.contextMenuProviders?.map(x => x.getItems(context.tab!, tabHeader)) ?? [])
                sections.forEach((section, providerIndex) => {
                    for (const command of section.map(x => Command.fromMenuItem(x)).flat()) {
                        const existing = legacyItems.find(x => x.id === command.id)
                        if (existing) {
                            if (!existing.locations.includes(location)) {
                                existing.locations.push(location)
                            }
                            continue
                        }
                        legacyItems.push({
                            ...command,
                            locations: [location],
                            group: `legacy:${providerIndex}`,
                            weight: this.contextMenuProviders![providerIndex].weight,
                        })
                    }
                })
            }
        }

        const commands = [
            ...buttons.map(x => Command.fromToolbarButton(x)),
            ...legacyItems,
        ]

        for (const provider of this.config.enabledServices(this.commandProviders)) {
            commands.push(...await provider.provide(context))
        }

        return commands
            .filter(c => !this.config.store.commandBlacklist.includes(c.id))
            .sort((a, b) => (a.weight ?? 0) - (b.weight ?? 0))
            .map(command => {
                // Plugins built against the older API may leave this out
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                command.locations ??= []
                if (command.run) {
                    const run = command.run
                    command.run = async () => {
                        // Serialize execution
                        this.lastCommand = this.lastCommand.finally(run)
                        await this.lastCommand
                    }
                }
                return command
            })
    }

    async getCommandsWithContexts (context: CommandContext[]): Promise<Command[]> {
        let commands: Command[] = []

        for (const commandSet of await Promise.all(context.map(x => this.getCommands(x)))) {
            for (const command of commandSet) {
                if (command.id) {
                    // eslint-disable-next-line @typescript-eslint/no-loop-func
                    commands = commands.filter(x => x.id !== command.id)
                }
                commands.push(command)
            }
        }

        return commands
    }

    async run (id: string, context: CommandContext): Promise<void> {
        const commands = await this.getCommands(context)
        const command = commands.find(x => x.id === id)
        await command?.run?.()
    }

    /**
     * Runs the command bound to this hotkey in the active tab / focused pane.
     * Bypasses getCommands(): no legacy items or blacklist, and no queue,
     * so a slow command doesn't hold up the next keypress.
     * @hidden
     */
    async runHotkey (hotkey: string): Promise<void> {
        // Captured before any await: the hotkey acts on what was focused when pressed
        const contexts = this.getActiveContexts()
        const find = async (providers: CommandProvider[]): Promise<Command|undefined> => {
            const found = await Promise.all(contexts.map(async context => {
                const matches = await Promise.all(providers.map(async provider => {
                    const command = (await provider.provide(context)).find(x => x.hotkey === hotkey)
                    if (command) {
                        this.hotkeyProviders.set(hotkey, (this.hotkeyProviders.get(hotkey) ?? new Set()).add(provider))
                    }
                    return command
                }))
                return matches.find(x => x)
            }))
            // Most specific context wins, as in getCommandsWithContexts
            return found.filter(x => x).pop()
        }
        // ponytail: providers can't declare hotkeys up front, so remember which ones answered and
        // only ask those; a miss (e.g. a terminal hotkey on the settings tab) still asks every provider.
        // Most hotkeys aren't commands at all (Ctrl-C, Home, scrolling...) and asking is not free, so a
        // hotkey nobody claimed isn't asked about again for a moment - held keys would otherwise ask on
        // every repeat. Have providers declare their hotkeys if this window ever gets in the way.
        let command = await find([...this.hotkeyProviders.get(hotkey) ?? []])
        if (!command && Date.now() - (this.unclaimedHotkeys.get(hotkey) ?? 0) > UNCLAIMED_HOTKEY_RECHECK_INTERVAL) {
            command = await find(this.config.enabledServices(this.commandProviders))
            if (!command) {
                this.unclaimedHotkeys.set(hotkey, Date.now())
            }
        }
        await command?.run?.()
    }

    /** @hidden */
    getActiveContexts (): CommandContext[] {
        const contexts: CommandContext[] = [{}]
        if (this.app.activeTab) {
            contexts.push({ tab: this.app.activeTab })
        }
        if (this.app.activeTab instanceof SplitTabComponent) {
            const tab = this.app.activeTab.getFocusedTab()
            if (tab) {
                contexts.push({ tab })
            }
        }
        return contexts
    }

    async showSelector (): Promise<void> {
        if (this.showingSelector || this.selector.active) {
            return
        }

        this.showingSelector = true
        try {
            const commands = (await this.getCommandsWithContexts(this.getActiveContexts()))
                .filter(x => x.run)
                .sort(firstBy(x => x.weight ?? 0))

            await this.selector.show(
                this.translate.instant('Commands'),
                commands.map(c => ({
                    name: c.fullLabel ?? c.label,
                    callback: c.run,
                    icon: c.icon,
                })),
            )
        } finally {
            this.showingSelector = false
        }
    }

    /**
     * Each context contributes its own run of sections, in order - e.g. the tab's, then
     * the focused pane's. A command that an earlier context already provided isn't repeated,
     * so that the tab's "Close" isn't replaced by the pane's.
     * @hidden
     */
    async buildContextMenu (contexts: CommandContext[], location: CommandLocation): Promise<MenuItemOptions[]> {
        const seen = new Set<string>()
        const items: MenuItemOptions[] = []
        const contextMenu = location === CommandLocation.TabHeaderMenu || location === CommandLocation.TabBodyMenu

        for (const contextCommands of await Promise.all(contexts.map(x => this.getCommands({ ...x, contextMenu })))) {
            // getCommands() has sorted these by weight
            const commands = contextCommands.filter(x => x.locations.includes(location) && !(x.id && seen.has(x.id)))
            commands.filter(x => x.id).forEach(x => seen.add(x.id))

            const mapCommand = (command: Command): MenuItemOptions => {
                const submenu = command.id ? commands.filter(x => x.parent === command.id).map(mapCommand) : []
                return {
                    id: getContextMenuItemID(command.id),
                    label: command.label,
                    submenu: submenu.length ? submenu : undefined,
                    checked: command.checked,
                    enabled: !!command.run || !!submenu.length,
                    type: command.checked !== undefined ? 'checkbox' : undefined,
                    click: () => command.run?.(),
                }
            }

            // Sections appear where their first command sorts
            const groups = new Map<string|undefined, Command[]>()
            for (const command of commands.filter(x => !x.parent)) {
                groups.set(command.group, [...groups.get(command.group) ?? [], command])
            }
            for (const group of groups.values()) {
                items.push({ type: 'separator' })
                items.push(...group.map(mapCommand))
            }
        }

        if (!contextMenu) {
            return items.slice(1)
        }
        const settings = this.config.store.contextMenu
        const tabMenu = location === CommandLocation.TabHeaderMenu
        const disabledIds = (tabMenu ? settings?.disabledTabItems : settings?.disabledPaneItems) ?? []
        const order = (tabMenu ? settings?.tabItemsOrder : settings?.paneItemsOrder) ?? []
        const filtered = filterContextMenuItems(items.slice(1), disabledIds)
            .filter((item, index, all) => item.type !== 'separator'
                || (index > 0 && index < all.length - 1 && all[index - 1].type !== 'separator'))
        if (filtered[filtered.length - 1]?.type === 'separator') {
            filtered.pop()
        }
        return applyContextMenuOrder(filtered, order)
    }
}
