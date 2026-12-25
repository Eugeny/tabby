export interface RemoteForwardStopper {
    stopForwardingTCPPort: (host: string, port: number) => Promise<void>
}

export interface CancelablePortForward {
    type: string
    host: string
    port: number
}

const DEFAULT_CANCEL_TIMEOUT_MS = 2000

/**
 * Cancel active remote port forwards before disconnecting so the SSH server
 * releases its listening sockets promptly on session teardown. Bounded by a
 * timeout so a stalled connection never blocks tab destruction.
 */
export async function cancelRemotePortForwards (
    ssh: RemoteForwardStopper,
    forwardedPorts: readonly CancelablePortForward[],
    options: { timeoutMs?: number, onError?: (port: CancelablePortForward, error: unknown) => void } = {},
): Promise<CancelablePortForward[]> {
    const remotePorts = forwardedPorts.filter(port => port.type === 'Remote')
    if (remotePorts.length === 0) {
        return []
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined = undefined
    const cancelAll = Promise.allSettled(
        remotePorts.map(async port => {
            try {
                await ssh.stopForwardingTCPPort(port.host, port.port)
            } catch (error) {
                options.onError?.(port, error)
            }
        }),
    )
    const timeout = new Promise<void>(resolve => {
        timeoutHandle = setTimeout(resolve, timeoutMs)
        timeoutHandle.unref()
    })

    try {
        await Promise.race([cancelAll, timeout])
    } finally {
        clearTimeout(timeoutHandle)
    }

    return remotePorts
}
