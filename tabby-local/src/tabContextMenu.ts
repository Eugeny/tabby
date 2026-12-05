import { Injectable } from '@angular/core'
import { TranslateService, ContextMenuItemDefinitionProvider, ContextMenuItemDefinition } from 'tabby-core'

/** @hidden */
@Injectable()
export class LocalContextMenuItemDefinitions extends ContextMenuItemDefinitionProvider {
    constructor (private translate: TranslateService) {
        super()
    }

    getItems (): ContextMenuItemDefinition[] {
        return [
            { id: 'new-terminal', name: this.translate.instant('New terminal'), weight: 11 },
            { id: 'new-with-profile', name: this.translate.instant('New with profile'), weight: 12 },
            { id: 'new-admin-tab', name: this.translate.instant('New admin tab'), weight: 13 },
            { id: 'duplicate-as-admin', name: this.translate.instant('Duplicate as administrator'), scope: 'tab', weight: 14 },
        ]
    }
}
