/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component } from '@angular/core'

import { FullyDefined, HostAppService, Platform, ProfileSettingsComponent } from 'tabby-core'
import { TelnetProfile } from '../session'
import { TelnetProfilesService } from '../profiles'

/** @hidden */
@Component({
    templateUrl: './telnetProfileSettings.component.pug',
})
export class TelnetProfileSettingsComponent implements ProfileSettingsComponent<TelnetProfile, TelnetProfilesService> {
    profile: FullyDefined<TelnetProfile>
    Platform = Platform

    constructor (public hostApp: HostAppService) { }
}
