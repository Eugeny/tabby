import { Injectable } from '@angular/core'
import { TranslateService, ContextMenuItemDefinitionProvider, ContextMenuItemDefinition } from 'tabby-core'

/** @hidden */
@Injectable()
export class SSHContextMenuItemDefinitions extends ContextMenuItemDefinitionProvider {
    constructor (private translate: TranslateService) {
        super()
    }

    getItems (): ContextMenuItemDefinition[] {
        return [
            { id: 'open-sftp-panel', name: this.translate.instant('Open SFTP panel'), weight: 10.5 },
            { id: 'launch-winscp', name: this.translate.instant('Launch WinSCP'), weight: 10.51 },
        ]
    }
}
