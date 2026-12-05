import { Injectable } from '@angular/core'
import { TranslateService, ContextMenuItemDefinitionProvider, ContextMenuItemDefinition } from 'tabby-core'

/** @hidden */
@Injectable()
export class TerminalContextMenuItemDefinitions extends ContextMenuItemDefinitionProvider {
    constructor (private translate: TranslateService) {
        super()
    }

    getItems (): ContextMenuItemDefinition[] {
        return [
            { id: 'copy', name: this.translate.instant('Copy'), scope: 'pane', weight: -10 },
            { id: 'paste', name: this.translate.instant('Paste'), scope: 'pane', weight: -9.9 },
            { id: 'show-toolbar', name: this.translate.instant('Show toolbar'), weight: 1 },
            { id: 'copy-current-path', name: this.translate.instant('Copy current path'), weight: 1.01 },
            { id: 'focus-all-tabs', name: this.translate.instant('Focus all tabs'), weight: 1.02 },
            { id: 'focus-all-panes', name: this.translate.instant('Focus all panes'), weight: 1.03 },
            { id: 'disconnect', name: this.translate.instant('Disconnect'), weight: 1.2 },
            { id: 'reconnect', name: this.translate.instant('Reconnect'), weight: 1.21 },
            { id: 'save-as-profile', name: this.translate.instant('Save as profile'), weight: 0.1 },
        ]
    }
}
