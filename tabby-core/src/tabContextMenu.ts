import { Injectable } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { ContextMenuItemDefinitionProvider, ContextMenuItemDefinition } from './api/contextMenuItemProvider'

/** @hidden */
@Injectable()
export class CoreContextMenuItemDefinitions extends ContextMenuItemDefinitionProvider {
    constructor (private translate: TranslateService) {
        super()
    }

    getItems (): ContextMenuItemDefinition[] {
        return [
            { id: 'close', name: this.translate.instant('Close'), weight: 99 },
            { id: 'close-other', name: this.translate.instant('Close other tabs'), scope: 'tab', weight: 99.1 },
            { id: 'close-right', name: this.translate.instant('Close tabs to the right'), scope: 'tab', weight: 99.2 },
            { id: 'close-left', name: this.translate.instant('Close tabs to the left'), scope: 'tab', weight: 99.3 },
            { id: 'split', name: this.translate.instant('Split'), weight: 99.5 },
            { id: 'rename', name: this.translate.instant('Rename tab'), scope: 'tab', weight: -1.7 },
            { id: 'duplicate', name: this.translate.instant('Duplicate tab'), scope: 'tab', weight: -1.6 },
            { id: 'pin', name: this.translate.instant('Pin tab'), scope: 'tab', weight: -1.5 },
            { id: 'color', name: this.translate.instant('Color'), scope: 'tab', weight: -1.4 },
            { id: 'save-layout-as-profile', name: this.translate.instant('Save layout as profile'), scope: 'tab', weight: -1.3 },
            { id: 'notify-done', name: this.translate.instant('Notify when done'), weight: 0.01 },
            { id: 'notify-activity', name: this.translate.instant('Notify on activity'), weight: 0.02 },
            { id: 'switch-profile', name: this.translate.instant('Switch profile'), weight: 10.1 },
        ]
    }
}
