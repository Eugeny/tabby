import { Injectable } from '@angular/core'
import { HotkeyDescription, HotkeyProvider, TranslateService } from 'tabby-core'

/** @hidden */
@Injectable()
export class TerminalHotkeyProvider extends HotkeyProvider {
    hotkeys: HotkeyDescription[] = [
        {
            id: 'copy',
            name: this.translate.instant('Copy to clipboard'),
        },
        {
            id: 'paste',
            name: this.translate.instant('Paste from clipboard'),
        },
        {
            id: 'select-all',
            name: this.translate.instant('Select all'),
        },
        {
            id: 'home',
            name: this.translate.instant('Beginning of the line'),
        },
        {
            id: 'end',
            name: this.translate.instant('End of the line'),
        },
        {
            id: 'previous-word',
            name: this.translate.instant('Jump to previous word'),
        },
        {
            id: 'next-word',
            name: this.translate.instant('Jump to next word'),
        },
        {
            id: 'delete-previous-word',
            name: this.translate.instant('Delete previous word'),
        },
        {
            id: 'delete-line',
            name: this.translate.instant('Delete entire line'),
        },
        {
            id: 'delete-next-word',
            name: this.translate.instant('Delete next word'),
        },
        {
            id: 'clear',
            name: this.translate.instant('Clear terminal'),
        },
        {
            id: 'zoom-in',
            name: this.translate.instant('Zoom in'),
        },
        {
            id: 'zoom-out',
            name: this.translate.instant('Zoom out'),
        },
        {
            id: 'reset-zoom',
            name: this.translate.instant('Reset zoom'),
        },
        {
            id: 'ctrl-c',
            name: this.translate.instant('Intelligent Ctrl-C (copy/abort)'),
        },
        {
            id: 'copy-current-path',
            name: this.translate.instant('Copy current path'),
        },
        {
            id: 'search',
            name: this.translate.instant('Search'),
        },
        {
            id: 'pane-focus-all',
            name: this.translate.instant('Focus all panes at once (broadcast)'),
        },
        {
            id: 'pane-toggle-broadcast-group',
            name: this.translate.instant('Add or remove the current pane from the broadcast group'),
        },
        {
            id: 'focus-all-tabs',
            name: this.translate.instant('Focus all tabs at once (broadcast)'),
        },
        {
            id: 'scroll-to-top',
            name: this.translate.instant('Scroll terminal to top'),
        },
        {
            id: 'scroll-page-up',
            name: this.translate.instant('Scroll terminal one page up'),
        },
        {
            id: 'scroll-up',
            name: this.translate.instant('Scroll terminal one line up'),
        },
        {
            id: 'scroll-down',
            name: this.translate.instant('Scroll terminal one line down'),
        },
        {
            id: 'scroll-page-down',
            name: this.translate.instant('Scroll terminal one page down'),
        },
        {
            id: 'scroll-to-bottom',
            name: this.translate.instant('Scroll terminal to bottom'),
        },
        {
            id: 'reconnect-tab',
            name: this.translate.instant('Reconnect current tab (Serial/Telnet/SSH)'),
        },
        {
            id: 'disconnect-tab',
            name: this.translate.instant('Disconnect current tab (Serial/Telnet/SSH)'),
        },
        {
            id: 'switch-meta-option',
            name: this.translate.instant('Toggle the Option key between Meta and normal (macOS)'),
        },
        {
            id: 'debug-save-state',
            name: this.translate.instant('Save terminal state (debug)'),
        },
        {
            id: 'debug-load-state',
            name: this.translate.instant('Load terminal state (debug)'),
        },
        {
            id: 'debug-copy-state',
            name: this.translate.instant('Copy terminal state (debug)'),
        },
        {
            id: 'debug-paste-state',
            name: this.translate.instant('Paste terminal state (debug)'),
        },
        {
            id: 'debug-save-output',
            name: this.translate.instant('Save session output (debug)'),
        },
        {
            id: 'debug-load-output',
            name: this.translate.instant('Load session output (debug)'),
        },
        {
            id: 'debug-copy-output',
            name: this.translate.instant('Copy session output (debug)'),
        },
        {
            id: 'debug-paste-output',
            name: this.translate.instant('Paste session output (debug)'),
        },
        {
            id: 'insert-new-line',
            name: this.translate.instant('Insert new line'),
        },
    ]

    constructor (private translate: TranslateService) { super() }

    async provide (): Promise<HotkeyDescription[]> {
        return this.hotkeys
    }
}

