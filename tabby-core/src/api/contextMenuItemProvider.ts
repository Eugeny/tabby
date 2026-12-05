/**
 * Which context menu(s) an item can appear in.
 */
export type ContextMenuItemScope = 'tab' | 'pane' | 'both'

/**
 * Describes a single togglable entry in the "Context menu" settings tab.
 */
export interface ContextMenuItemDefinition {
    /** Must match the `id` set on the corresponding `MenuItemOptions` */
    id: string

    /** Human readable, translatable name shown in the settings UI */
    name: string

    /**
     * Which menu(s) this item can appear in - the tab bar's context menu,
     * a pane's context menu, or both. Defaults to `'both'` when omitted.
     */
    scope?: ContextMenuItemScope

    /**
     * Determines this item's default position among never-customized items,
     * mirroring the command's `weight` at runtime (lower sorts earlier).
     * Keep this in sync with the command so the "Context menu" settings
     * tab's default order matches the live menu. Defaults to `0` when
     * omitted.
     */
    weight?: number
}

/**
 * Extend to contribute configurable context menu items to the
 * "Context menu" settings tab. Items registered here can be individually
 * enabled or disabled by the user; disabled items are hidden from every
 * tab and pane context menu.
 */
export abstract class ContextMenuItemDefinitionProvider {
    abstract getItems (): ContextMenuItemDefinition[]
}

// Keep saved editor IDs stable after migrating the built-in menus to commands.
const CONTEXT_MENU_ITEM_IDS: Record<string, string> = {
    'core:close-tab': 'close',
    'core:close': 'close',
    'core:close-other-tabs': 'close-other',
    'core:close-tabs-to-the-right': 'close-right',
    'core:close-tabs-to-the-left': 'close-left',
    'core:split': 'split',
    'core:rename-tab': 'rename',
    'core:duplicate-tab': 'duplicate',
    'core:pin-tab': 'pin',
    'core:tab-color': 'color',
    'core:save-split-tab-as-profile': 'save-layout-as-profile',
    'core:notify-when-done': 'notify-done',
    'core:notify-on-activity': 'notify-activity',
    'core:switch-profile': 'switch-profile',
    'terminal:copy': 'copy',
    'terminal:paste': 'paste',
    'terminal:show-toolbar': 'show-toolbar',
    'terminal:copy-current-path': 'copy-current-path',
    'terminal:focus-all-tabs': 'focus-all-tabs',
    'terminal:focus-all-panes': 'focus-all-panes',
    'terminal:disconnect': 'disconnect',
    'terminal:reconnect': 'reconnect',
    'terminal:save-as-profile': 'save-as-profile',
    'local:new-tab': 'new-terminal',
    'local:new-tab-with-profile': 'new-with-profile',
    'local:new-tab-as-administrator-with-profile': 'new-admin-tab',
    'local:duplicate-tab-as-administrator': 'duplicate-as-admin',
    'ssh:open-sftp-panel': 'open-sftp-panel',
    'ssh:open-winscp': 'launch-winscp',
    'electron:export-terminal-to-file': 'export-to-file',
}

/** @hidden */
export function getContextMenuItemID (id: string|undefined): string|undefined {
    return id ? CONTEXT_MENU_ITEM_IDS[id] ?? id : undefined
}
