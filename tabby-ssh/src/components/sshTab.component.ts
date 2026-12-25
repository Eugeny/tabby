import * as russh from 'russh'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import colors from 'ansi-colors'
import { Component, Injector, HostListener } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { GetRecoveryTokenOptions, Platform, ProfilesService, RecoveryToken } from 'tabby-core'
import { BaseTerminalTabComponent, ConnectableTerminalTabComponent } from 'tabby-terminal'
import { SSHService } from '../services/ssh.service'
import { KeyboardInteractivePrompt, SSHSession } from '../session/ssh'
import { SSHPortForwardingModalComponent } from './sshPortForwardingModal.component'
import { SSHProfile } from '../api'
import { SSHShellSession } from '../session/shell'
import { SSHMultiplexerService } from '../services/sshMultiplexer.service'
import { getMetricsPollIntervalMs, SystemMetrics } from '../services/systemMetrics'

/** @hidden */
@Component({
    selector: 'ssh-tab',
    template: `${BaseTerminalTabComponent.template} ${require('./sshTab.component.pug')}`,
    styles: [
        ...BaseTerminalTabComponent.styles,
        require('./sshTab.component.scss'),
    ],
    animations: BaseTerminalTabComponent.animations,
})
export class SSHTabComponent extends ConnectableTerminalTabComponent<SSHProfile> {
    Platform = Platform
    sshSession: SSHSession|null = null
    session: SSHShellSession|null = null
    sftpPanelVisible = false
    sftpPath = '/'
    enableToolbar = true
    activeKIPrompt: KeyboardInteractivePrompt|null = null
    systemMetrics: SystemMetrics|null = null
    metricsUnavailable = false
    metricsStale = false
    metricsError: string|null = null
    private metricsTimer: ReturnType<typeof setTimeout>|null = null
    private metricsPollInFlight = false

    constructor (
        injector: Injector,
        public ssh: SSHService,
        private ngbModal: NgbModal,
        private profilesService: ProfilesService,
        private sshMultiplexer: SSHMultiplexerService,
    ) {
        super(injector)
        this.sessionChanged$.subscribe(() => {
            this.activeKIPrompt = null
        })
    }

    ngOnInit (): void {
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'home':
                    this.sendInput('\x1bOH' )
                    break
                case 'end':
                    this.sendInput('\x1bOF' )
                    break
            }
        })

        // Refresh as soon as the tab regains focus so a stale bar does not
        // wait for the next polling tick (the base class sets hasFocus before
        // this subscription runs).
        this.subscribeUntilDestroyed(this.focused$, () => {
            if (this.profile.options.showSystemMetrics && (this.metricsStale || !this.systemMetrics)) {
                void this.refreshSystemMetrics()
            }
        })

        super.ngOnInit()
    }

    async setupOneSession (injector: Injector, profile: SSHProfile, multiplex = true): Promise<SSHSession> {
        let session = await this.sshMultiplexer.getSession(profile)
        if (!multiplex || !session || !profile.options.reuseSession) {
            session = new SSHSession(injector, profile)

            if (profile.options.jumpHost) {
                const jumpConnection = (await this.profilesService.getProfiles()).find(x => x.id === profile.options.jumpHost)

                if (!jumpConnection) {
                    throw new Error(`${profile.options.host}: jump host "${profile.options.jumpHost}" not found in your config`)
                }

                // The non-multiplexed retry must not pick the same (possibly dead) jump connection from the cache again
                const jumpSession = await this.setupOneSession(
                    this.injector,
                    this.profilesService.getConfigProxyForProfile<SSHProfile>(jumpConnection),
                    multiplex,
                )

                jumpSession.ref()
                session.willDestroy$.subscribe(() => jumpSession.unref())
                jumpSession.willDestroy$.subscribe(() => {
                    if (session?.open) {
                        session.destroy()
                    }
                })

                if (!(jumpSession.ssh instanceof russh.AuthenticatedSSHClient)) {
                    throw new Error('Jump session is not authenticated yet somehow')
                }

                try {
                    session.jumpChannel = await jumpSession.ssh.openTCPForwardChannel({
                        addressToConnectTo: profile.options.host,
                        portToConnectTo: profile.options.port ?? 22,
                        originatorAddress: '127.0.0.1',
                        originatorPort: 0,
                    })
                } catch (err) {
                    // A failure on a reused connection is retried on a fresh one first
                    if (!multiplex) {
                        this.notifications.error(
                            this.translate.instant(_('Could not set up port forward on {host}'), { host: jumpConnection.name }),
                            err.toString(),
                        )
                    }
                    throw err
                }
            }
        }

        this.attachSessionHandler(session.serviceMessage$, msg => {
            msg = msg.replace(/\n/g, '\r\n      ')
            this.write(`\r${colors.black.bgWhite(' SSH ')} ${msg}\r\n`)
        })

        this.attachSessionHandler(session.willDestroy$, () => {
            this.activeKIPrompt = null
        })

        this.attachSessionHandler(session.keyboardInteractivePrompt$, prompt => {
            this.activeKIPrompt = prompt
            setTimeout(() => {
                this.frontend?.scrollToBottom()
            })
        })

        if (!session.open) {
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` Connecting to ${session.profile.name}\r\n`)

            this.startSpinner(this.translate.instant(_('Connecting')))

            try {
                await session.start()
            } finally {
                this.stopSpinner()
            }

            this.sshMultiplexer.addSession(session)
        }

        return session
    }

    protected onSessionDestroyed (): void {
        if (this.frontend) {
            // Session was closed abruptly
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` ${this.sshSession?.profile.options.host}: session closed\r\n`)

            super.onSessionDestroyed()
        }
    }

    private async initializeSessionMaybeMultiplex (multiplex = true): Promise<void> {
        this.sshSession = await this.setupOneSession(this.injector, this.profile, multiplex)
        const session = new SSHShellSession(this.injector, this.sshSession, this.profile)

        this.setSession(session)
        this.attachSessionHandler(session.serviceMessage$, msg => {
            msg = msg.replace(/\n/g, '\r\n      ')
            this.write(`\r${colors.black.bgWhite(' SSH ')} ${msg}\r\n`)
            session.resize(this.size.columns, this.size.rows)
        })

        await session.start()

        this.session?.resize(this.size.columns, this.size.rows)
    }

    async initializeSession (): Promise<void> {
        await super.initializeSession()
        try {
            await this.initializeSessionMaybeMultiplex(true)
        } catch {
            try {
                await this.initializeSessionMaybeMultiplex(false)
            } catch (e) {
                console.error('SSH session initialization failed', e)
                this.write(colors.black.bgRed(' X ') + ' ' + colors.red(e.message) + '\r\n')
                return
            }
        }
        this.startSystemMetricsPolling()
    }

    private startSystemMetricsPolling (): void {
        if (this.metricsTimer) {
            clearTimeout(this.metricsTimer)
            this.metricsTimer = null
        }
        this.systemMetrics = null
        this.metricsUnavailable = false
        this.metricsStale = false
        this.metricsError = null
        if (!this.profile.options.showSystemMetrics || !this.sshSession) {
            return
        }
        void this.refreshSystemMetrics()
        this.scheduleNextMetricsPoll()
    }

    private scheduleNextMetricsPoll (): void {
        if (this.metricsTimer) {
            clearTimeout(this.metricsTimer)
            this.metricsTimer = null
        }
        if (!this.profile.options.showSystemMetrics || !this.sshSession?.open) {
            return
        }
        const delayMs = getMetricsPollIntervalMs(this.systemMetrics?.platform ?? null)
        this.metricsTimer = setTimeout(() => {
            this.metricsTimer = null
            if (!this.profile.options.showSystemMetrics || !this.sshSession?.open) {
                return
            }
            if (this.hasFocus) {
                void this.refreshSystemMetrics()
            }
            this.scheduleNextMetricsPoll()
        }, delayMs)
    }

    private async refreshSystemMetrics (): Promise<void> {
        if (this.metricsPollInFlight || !this.sshSession?.open || !this.hasFocus) {
            return
        }
        this.metricsPollInFlight = true
        try {
            this.systemMetrics = await this.sshSession.getSystemMetrics()
            this.metricsUnavailable = false
            this.metricsStale = false
            this.metricsError = null
        } catch (error) {
            // Keep the last good sample on screen and mark it stale; only claim
            // "unavailable" when there is nothing to show at all.
            if (this.systemMetrics) {
                this.metricsStale = true
            } else {
                this.metricsUnavailable = true
            }
            this.metricsError = error instanceof Error ? error.message : String(error)
        } finally {
            this.metricsPollInFlight = false
            this.scheduleNextMetricsPoll()
        }
    }

    get metricsPlatformIcon (): string {
        switch (this.systemMetrics?.platform) {
            case 'linux':
                return 'fab fa-linux'
            case 'windows':
                return 'fab fa-windows'
            case 'macos':
                return 'fab fa-apple'
            case 'freebsd':
                return 'fab fa-freebsd'
            case 'esxi':
                return 'fas fa-layer-group'
            case 'openwrt':
                return 'fas fa-wifi'
            case 'mikrotik':
                return 'fas fa-network-wired'
            default:
                return 'fas fa-server'
        }
    }

    formatUptime (seconds: number): string {
        const days = Math.floor(seconds / 86400)
        const hours = Math.floor((seconds % 86400) / 3600)
        const minutes = Math.floor((seconds % 3600) / 60)
        return days ? `${days}d ${hours}h` : `${hours}h ${minutes}m`
    }

    async getRecoveryToken (options?: GetRecoveryTokenOptions): Promise<RecoveryToken> {
        const token = await super.getRecoveryToken(options)
        if (this.profile.options.rememberCwd) {
            const cwd = await this.session?.getWorkingDirectory() ?? this.profile.options.cwd
            if (cwd) {
                token.profile = {
                    ...token.profile,
                    options: {
                        ...token.profile.options,
                        cwd,
                    },
                }
            }
        }
        return token
    }

    showPortForwarding (): void {
        const modal = this.ngbModal.open(SSHPortForwardingModalComponent).componentInstance as SSHPortForwardingModalComponent
        modal.session = this.sshSession!
    }

    async canClose (): Promise<boolean> {
        if (!this.session?.open) {
            return true
        }
        if (!(this.profile.options.warnOnClose ?? this.config.store.ssh.warnOnClose)) {
            return true
        }
        return (await this.platform.showMessageBox(
            {
                type: 'warning',
                message: this.translate.instant(_('Disconnect from {host}?'), this.profile.options),
                buttons: [
                    this.translate.instant(_('Disconnect')),
                    this.translate.instant(_('Do not close')),
                ],
                defaultId: 0,
                cancelId: 1,
            },
        )).response === 0
    }

    async openSFTP (): Promise<void> {
        this.sftpPath = await this.session?.getWorkingDirectory() ?? this.sftpPath
        setTimeout(() => {
            this.sftpPanelVisible = true
        }, 100)
    }

    @HostListener('click')
    onClick (): void {
        this.sftpPanelVisible = false
    }

    protected isSessionExplicitlyTerminated (): boolean {
        return super.isSessionExplicitlyTerminated() ||
        this.recentInputs.charCodeAt(this.recentInputs.length - 1) === 4 ||
        this.recentInputs.endsWith('exit\r')
    }

    ngOnDestroy (): void {
        if (this.metricsTimer) {
            clearTimeout(this.metricsTimer)
            this.metricsTimer = null
        }
        super.ngOnDestroy()
    }
}
