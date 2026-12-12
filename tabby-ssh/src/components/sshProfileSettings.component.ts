/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import { Component, ViewChild } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { firstBy } from 'thenby'

import { FileProvidersService, Platform, PlatformService, HostAppService, PromptModalComponent, PartialProfile, ProfilesService, ProfileSettingsComponent, FullyDefined, ProxifiedConfig, TranslateService, SelectorService } from 'tabby-core'
import { LoginScriptsSettingsComponent } from 'tabby-terminal'
import { PasswordStorageService } from '../services/passwordStorage.service'
import { ForwardedPortConfig, SSHAlgorithmType, SSHProfile } from '../api'
import { supportedAlgorithms } from '../algorithms'
import { SSHProfilesService } from '../profiles'
import { SSHAgentService } from '../services/sshAgent.service'
import * as russh from 'russh'

/** @hidden */
@Component({
    templateUrl: './sshProfileSettings.component.pug',
})
export class SSHProfileSettingsComponent implements ProfileSettingsComponent<SSHProfile, SSHProfilesService> {
    Platform = Platform
    profile: ProxifiedConfig<FullyDefined<SSHProfile>>
    hasSavedPassword: boolean
    loadingAgentKeys = false
    agentKeyError: string|null = null

    connectionMode: 'direct'|'proxyCommand'|'jumpHost'|'socksProxy'|'httpProxy' = 'direct'

    supportedAlgorithms = supportedAlgorithms
    algorithms: Record<string, Record<string, boolean>> = {}
    jumpHosts: PartialProfile<SSHProfile>[]
    @ViewChild('loginScriptsSettings') loginScriptsSettings: LoginScriptsSettingsComponent|null

    constructor (
        public hostApp: HostAppService,
        private profilesService: ProfilesService,
        private passwordStorage: PasswordStorageService,
        private ngbModal: NgbModal,
        private fileProviders: FileProvidersService,
        private platform: PlatformService,
        private translate: TranslateService,
        private agent: SSHAgentService,
        private selector: SelectorService,
    ) { }

    async ngOnInit () {
        this.jumpHosts = (await this.profilesService.getProfiles({ includeBuiltin: false })).filter(x => x.type === 'ssh' && x !== this.profile)
        this.jumpHosts.sort(firstBy(x => this.getJumpHostLabel(x)))

        for (const k of Object.values(SSHAlgorithmType)) {
            this.algorithms[k] = {}
            for (const alg of this.profile.options.algorithms[k]) {
                this.algorithms[k][alg] = true
            }
        }

        if (this.profile.options.proxyCommand) {
            this.connectionMode = 'proxyCommand'
        } else if (this.profile.options.jumpHost) {
            this.connectionMode = 'jumpHost'
        } else if (this.profile.options.socksProxyHost) {
            this.connectionMode = 'socksProxy'
        } else if (this.profile.options.httpProxyHost) {
            this.connectionMode = 'httpProxy'
        }

        if (this.profile.options.user) {
            try {
                const savedPassword = await this.passwordStorage.loadPassword(this.profile)
                this.hasSavedPassword = savedPassword != null
            } catch (e) {
                console.error('Could not check for saved password', e)
            }
        }
    }

    getJumpHostLabel (p: PartialProfile<SSHProfile>) {
        return p.group ? `${this.profilesService.resolveProfileGroupName(p.group)} / ${p.name}` : p.name
    }

    async setPassword () {
        const modal = this.ngbModal.open(PromptModalComponent)
        modal.componentInstance.prompt = `Password for ${this.profile.options.user}@${this.profile.options.host}`
        modal.componentInstance.password = true
        try {
            const result = await modal.result.catch(() => null)
            // Allow saving a blank password (servers with PermitEmptyPasswords),
            // but guard against a malformed modal result carrying no string value.
            if (typeof result?.value !== 'string') {
                return
            }
            // An empty field is far more often an accidental OK than a deliberate
            // blank password, and a stored blank is then offered - and rejected -
            // on every connection, so make the intent explicit.
            if (result.value === '' && !await this.confirmBlankPassword()) {
                return
            }
            this.passwordStorage.savePassword(this.profile, result.value)
            this.hasSavedPassword = true
        } catch { }
    }

    private async confirmBlankPassword (): Promise<boolean> {
        return (await this.platform.showMessageBox({
            type: 'warning',
            message: this.translate.instant(_('Save an empty password?')),
            detail: this.translate.instant(_('This only works if the server permits empty passwords. Tabby will offer it on every connection.')),
            buttons: [
                this.translate.instant(_('Save')),
                this.translate.instant(_('Cancel')),
            ],
            defaultId: 0,
            cancelId: 1,
        })).response === 0
    }

    clearSavedPassword () {
        this.hasSavedPassword = false
        this.passwordStorage.deletePassword(this.profile)
    }

    async addPrivateKey () {
        const ref = await this.fileProviders.selectAndStoreFile(`private key for ${this.profile.name}`).catch(() => null)
        if (ref) {
            this.profile.options.privateKeys = [
                ...this.profile.options.privateKeys,
                ref,
            ]
        }
    }

    removePrivateKey (path: string) {
        this.profile.options.privateKeys = this.profile.options.privateKeys.filter(x => x !== path)
    }

    get agentKeyFingerprint (): string {
        if (!this.profile.options.agentPublicKey) {
            return ''
        }
        try {
            return russh.parsePublicKey(this.profile.options.agentPublicKey).fingerprint()
        } catch {
            return this.translate.instant(_('Invalid public key'))
        }
    }

    async selectAgentKey (): Promise<void> {
        this.loadingAgentKeys = true
        this.agentKeyError = null
        try {
            const identities = await this.agent.listIdentities()
            if (!identities.length) {
                this.agentKeyError = this.translate.instant(_('The SSH agent has no usable keys'))
                return
            }
            const identity = await this.selector.show(this.translate.instant(_('Select an SSH agent public key')), identities.map(key => ({
                name: key.comment || key.type,
                description: `${key.type} · ${key.fingerprint}`,
                icon: 'fas fa-key',
                result: key,
            }))).catch(() => null)
            if (identity) {
                // Store only the public key: comments are not unique
                this.profile.options.agentPublicKey = identity.publicKey
            }
        } catch {
            this.agentKeyError = this.translate.instant(_('Could not list the SSH agent keys'))
        } finally {
            this.loadingAgentKeys = false
        }
    }

    clearAgentKey (): void {
        this.profile.options.agentPublicKey = null
        this.profile.options.agentIdentitiesOnly = false
        this.agentKeyError = null
    }

    save () {
        for (const k of Object.values(SSHAlgorithmType)) {
            this.profile.options.algorithms[k] = Object.entries(this.algorithms[k])
                .filter(([, v]) => !!v)
                .map(([key]) => key)
            if(k !== SSHAlgorithmType.COMPRESSION) { this.profile.options.algorithms[k].sort() }
        }

        if (this.connectionMode !== 'jumpHost') {
            this.profile.options.jumpHost = null
        }
        if (this.connectionMode !== 'proxyCommand') {
            this.profile.options.proxyCommand = null
        }
        if (this.connectionMode !== 'socksProxy') {
            this.profile.options.socksProxyHost = null
            this.profile.options.socksProxyPort = null
        }
        if (this.connectionMode !== 'httpProxy') {
            this.profile.options.httpProxyHost = null
            this.profile.options.httpProxyPort = null
        }

        this.loginScriptsSettings?.save()
    }

    onForwardAdded (fw: ForwardedPortConfig) {
        this.profile.options.forwardedPorts.push(fw)
    }

    onForwardRemoved (fw: ForwardedPortConfig) {
        this.profile.options.forwardedPorts = this.profile.options.forwardedPorts.filter(x => x !== fw)
    }

    getConnectionDropdownTitle () {
        return {
            direct: 'Direct',
            proxyCommand: 'Proxy command',
            jumpHost: 'Jump host',
            socksProxy: 'SOCKS proxy',
            httpProxy: 'HTTP proxy',
        }[this.connectionMode]
    }
}
