import { Component, HostBinding } from '@angular/core'
import { ConfigService, HostAppService, Platform, PlatformService, altKeyName, metaKeyName } from 'tabby-core'
import { MAX_NOWRAP_COLS } from '../frontends/lineWrap'

/** @hidden */
@Component({
    templateUrl: './terminalSettingsTab.component.pug',
})
export class TerminalSettingsTabComponent {
    Platform = Platform
    altKeyName = altKeyName
    metaKeyName = metaKeyName
    wrapLinesMaxLengthDraft: number

    @HostBinding('class.content-box') true

    constructor (
        public config: ConfigService,
        public hostApp: HostAppService,
        private platform: PlatformService,
    ) {
        this.wrapLinesMaxLengthDraft = Number(this.config.store.terminal.wrapLinesMaxLength) || 0
    }

    openWSLVolumeMixer (): void {
        this.platform.openPath('sndvol.exe')
        this.platform.exec('wsl.exe', ['tput', 'bel'])
    }

    onWrapLinesMaxLengthChange (value: number): void {
        this.wrapLinesMaxLengthDraft = value
    }

    onWrapLinesMaxLengthCommit (): void {
        const raw = Number(this.wrapLinesMaxLengthDraft)
        const value = Number.isFinite(raw) && raw > 0
            ? Math.min(Math.floor(raw), MAX_NOWRAP_COLS)
            : 0
        this.wrapLinesMaxLengthDraft = value
        this.config.store.terminal.wrapLinesMaxLength = value
        this.config.save()
    }
}
