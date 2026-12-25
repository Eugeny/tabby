/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { debounce } from 'utils-decorators/dist/esm/debounce/debounce'
import { Component, HostBinding, Inject, NgZone, Optional } from '@angular/core'
import {
    DockingService,
    ConfigService,
    Theme,
    HostAppService,
    Platform,
    isWindowsBuild,
    WIN_BUILD_FLUENT_BG_SUPPORTED,
    BaseComponent,
    Screen,
    PlatformService,
} from 'tabby-core'


/** @hidden */
@Component({
    selector: 'window-settings-tab',
    templateUrl: './windowSettingsTab.component.pug',
})
export class WindowSettingsTabComponent extends BaseComponent {
    screens: Screen[]
    Platform = Platform
    isFluentVibrancySupported = false

    @HostBinding('class.content-box') true

    constructor (
        public config: ConfigService,
        public hostApp: HostAppService,
        public platform: PlatformService,
        public zone: NgZone,
        @Inject(Theme) public themes: Theme[],
        @Optional() public docking?: DockingService,
    ) {
        super()

        this.themes = config.enabledServices(this.themes)

        const dockingService = docking
        if (dockingService) {
            this.subscribeUntilDestroyed(dockingService.screensChanged$, () => {
                this.zone.run(() => this.screens = dockingService.getScreens())
            })
            this.screens = dockingService.getScreens()
        }

        this.isFluentVibrancySupported = isWindowsBuild(WIN_BUILD_FLUENT_BG_SUPPORTED)
    }

    get uiScalePercent (): number {
        const value = Number(this.config.store.appearance.uiScale ?? 1) || 1
        return Math.round(value * 100)
    }

    get profileTreeFontSizeLabel (): string {
        const value = Number(this.config.store.appearance.profileTreeFontSize ?? 1) || 1
        return `${value.toFixed(2)} rem`
    }

    resetUiScale () {
        this.config.store.appearance.uiScale = 1
        this.config.save()
    }

    resetProfileTreeFontSize () {
        this.config.store.appearance.profileTreeFontSize = 1
        this.config.save()
    }

    saveUiScale () {
        const raw = Number(this.config.store.appearance.uiScale ?? 1) || 1
        this.config.store.appearance.uiScale = Math.round(Math.min(1.5, Math.max(0.8, raw)) * 100) / 100
        this.saveConfiguration()
    }

    saveProfileTreeFontSize () {
        const raw = Number(this.config.store.appearance.profileTreeFontSize ?? 1) || 1
        this.config.store.appearance.profileTreeFontSize = Math.round(Math.min(1.5, Math.max(0.85, raw)) * 100) / 100
        this.saveConfiguration()
    }

    @debounce(500)
    saveConfiguration (requireRestart?: boolean) {
        this.config.save()
        if (requireRestart) {
            this.config.requestRestart()
        }
    }
}
