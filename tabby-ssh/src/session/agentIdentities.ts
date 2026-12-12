import { createHash } from 'crypto'

const MAX_REPLY_SIZE = 4 * 1024 * 1024
const MAX_IDENTITIES = 10000

export interface AgentIdentity {
    publicKey: string
    comment: string
    type: string
    fingerprint: string
}

/** Decode the standard SSH_AGENT_IDENTITIES_ANSWER payload, not a vendor API. */
export function parseAgentIdentities (payload: Buffer): AgentIdentity[] {
    if (payload.length < 5 || payload.length > MAX_REPLY_SIZE || payload[0] !== 12) {
        throw new Error('Invalid SSH agent identities reply')
    }
    const count = payload.readUInt32BE(1)
    if (count > MAX_IDENTITIES) {
        throw new Error('Too many SSH agent identities')
    }
    let offset = 5
    const readString = (): Buffer => {
        if (offset + 4 > payload.length) {
            throw new Error('Truncated SSH agent reply')
        }
        const length = payload.readUInt32BE(offset)
        offset += 4
        if (length > payload.length - offset) {
            throw new Error('Truncated SSH agent string')
        }
        const value = payload.subarray(offset, offset + length)
        offset += length
        return value
    }
    const identities: AgentIdentity[] = []
    for (let i = 0; i < count; i++) {
        const blob = readString()
        const comment = readString().toString('utf8').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 256)
        if (blob.length < 4) {
            throw new Error('Invalid SSH agent public key')
        }
        const typeLength = blob.readUInt32BE(0)
        if (!typeLength || typeLength > blob.length - 4) {
            throw new Error('Invalid SSH agent key type')
        }
        const type = blob.subarray(4, 4 + typeLength).toString('utf8')
        if (!/^[a-zA-Z0-9@._+-]+$/.test(type)) {
            throw new Error('Invalid SSH agent key type')
        }
        identities.push({
            publicKey: `${type} ${blob.toString('base64')}`,
            comment,
            type,
            fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`,
        })
    }
    if (offset !== payload.length) {
        throw new Error('Trailing data in SSH agent identities reply')
    }
    return identities
}

/** Compares OpenSSH public key lines by their key blob, ignoring any comment. */
export function agentHoldsKey (identities: readonly AgentIdentity[], publicKey: string): boolean {
    const blob = publicKey.trim().split(/\s+/)[1]
    return !!blob && identities.some(identity => identity.publicKey.split(' ')[1] === blob)
}

export interface AgentIdentityStream {
    data$: {
        subscribe: (observer: { next: (data: Uint8Array) => void, error: (error: unknown) => void, complete: () => void }) => { unsubscribe: () => void }
    }
    write: (data: Buffer) => Promise<void>
    close: () => Promise<void>
}

/** A bounded, single request over any transport supported by russh.SSHAgentStream. */
export function requestAgentIdentities (connect: () => Promise<AgentIdentityStream>, timeout = 5000): Promise<AgentIdentity[]> {
    return new Promise((resolve, reject) => {
        let stream: AgentIdentityStream|undefined = undefined
        let subscription: { unsubscribe: () => void }|undefined = undefined
        let timer: ReturnType<typeof setTimeout>|undefined = undefined
        let finished = false
        const isFinished = (): boolean => finished
        const header = Buffer.alloc(4)
        let headerBytes = 0
        let payload: Buffer|undefined = undefined
        let payloadBytes = 0
        const finish = (error?: unknown, identities?: AgentIdentity[]): void => {
            if (finished) {
                return
            }
            finished = true
            clearTimeout(timer)
            subscription?.unsubscribe()
            if (stream) {
                void stream.close().catch(() => undefined)
            }
            if (error) {
                reject(error)
            } else {
                resolve(identities ?? [])
            }
        }
        timer = setTimeout(() => finish(new Error('SSH agent identities request timed out')), timeout)
        void Promise.resolve().then(connect).then(connected => {
            if (finished) {
                void connected.close().catch(() => undefined)
                return
            }
            stream = connected
            subscription = connected.data$.subscribe({
                next: data => {
                    if (finished) {
                        return
                    }
                    try {
                        let offset = 0
                        if (headerBytes < header.length) {
                            const count = Math.min(header.length - headerBytes, data.length)
                            header.set(data.subarray(0, count), headerBytes)
                            headerBytes += count
                            offset += count
                            if (headerBytes < header.length) {
                                return
                            }
                            const length = header.readUInt32BE(0)
                            if (!length || length > MAX_REPLY_SIZE) {
                                throw new Error('Invalid SSH agent reply length')
                            }
                            // Allocate once, even when an agent sends a large reply byte by byte.
                            payload = Buffer.alloc(length)
                        }
                        if (!payload || data.length - offset > payload.length - payloadBytes) {
                            throw new Error('Invalid SSH agent reply length')
                        }
                        payload.set(data.subarray(offset), payloadBytes)
                        payloadBytes += data.length - offset
                        if (payloadBytes === payload.length) {
                            finish(undefined, parseAgentIdentities(payload))
                        }
                    } catch (error) {
                        finish(error)
                    }
                },
                error: error => finish(error),
                complete: () => finish(new Error('SSH agent closed before returning identities')),
            })
            if (isFinished()) {
                subscription.unsubscribe()
                return
            }
            // uint32 length=1, byte SSH_AGENTC_REQUEST_IDENTITIES=11. No signing request.
            void connected.write(Buffer.from([0, 0, 0, 1, 11])).catch(error => finish(error))
        }).catch(error => finish(error))
    })
}
