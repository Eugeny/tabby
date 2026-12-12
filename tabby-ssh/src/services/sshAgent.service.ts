import * as fs from 'mz/fs'
import { Injectable } from '@angular/core'
import { ConfigService, HostAppService, Platform } from 'tabby-core'
import * as russh from 'russh'
import { AgentIdentity, agentHoldsKey, requestAgentIdentities } from '../session/agentIdentities'

const WINDOWS_OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'

@Injectable({ providedIn: 'root' })
export class SSHAgentService {
    constructor (
        private config: ConfigService,
        private hostApp: HostAppService,
    ) { }

    async listIdentities (): Promise<AgentIdentity[]> {
        const spec = await this.getConnectionSpec()
        if (!spec) {
            throw new Error('No SSH agent is available')
        }
        const identities = await requestAgentIdentities(() => russh.SSHAgentStream.connect(spec))
        // Only offer identities the same SSH library can subsequently authenticate with.
        return identities.filter(identity => {
            try {
                russh.parsePublicKey(identity.publicKey)
                return true
            } catch {
                return false
            }
        })
    }

    /** Whether the agent holds this public key, or null if the agent could not be asked. */
    async holdsKey (spec: russh.AgentConnectionSpec, publicKey: string): Promise<boolean|null> {
        try {
            return agentHoldsKey(await requestAgentIdentities(() => russh.SSHAgentStream.connect(spec)), publicKey)
        } catch {
            return null
        }
    }

    async getConnectionSpec (report: (message: string) => void = () => undefined): Promise<russh.AgentConnectionSpec|null> {
        if (this.hostApp.platform === Platform.Windows) {
            if (this.config.store.ssh.agentType === 'auto') {
                let pipeExists = false
                try {
                    await fs.stat(WINDOWS_OPENSSH_AGENT_PIPE)
                    pipeExists = true
                } catch (e) {
                    if (e.code === 'EBUSY') {
                        pipeExists = true
                    }
                }

                if (pipeExists) {
                    return {
                        kind: 'named-pipe',
                        path: WINDOWS_OPENSSH_AGENT_PIPE,
                    }
                } else if (russh.isPageantRunning()) {
                    return {
                        kind: 'pageant',
                    }
                } else {
                    report(` Agent auth selected, but no running Agent process is found`)
                }
            } else if (this.config.store.ssh.agentType === 'pageant') {
                return {
                    kind: 'pageant',
                }
            } else {
                return {
                    kind: 'named-pipe',
                    path: this.config.store.ssh.agentPath || WINDOWS_OPENSSH_AGENT_PIPE,
                }
            }
        } else {
            const configuredPath = (this.config.store.ssh.agentPath ?? '').trim()
            const envPath = (process.env.SSH_AUTH_SOCK ?? '').trim()
            const agentSocketPath = configuredPath || envPath

            if (!agentSocketPath) {
                report(' Agent auth selected, but SSH_AUTH_SOCK is not set')
                return null
            }

            // Skip filesystem checks for abstract namespace sockets.
            if (!agentSocketPath.startsWith('@')) {
                try {
                    const stat = await fs.stat(agentSocketPath)
                    if (!stat.isSocket()) {
                        report(` Agent socket path is not a Unix socket: ${agentSocketPath}`)
                        return null
                    }
                } catch (e) {
                    // eslint-disable-next-line @typescript-eslint/no-base-to-string
                    report(` Could not access agent socket ${agentSocketPath}: ${e}`)
                    return null
                }
            }

            return {
                kind: 'unix-socket',
                path: agentSocketPath,
            }
        }
        return null
    }
}
