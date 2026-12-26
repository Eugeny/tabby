import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cancelRemotePortForwards } from '../src/session/remoteForwards.ts'

describe('cancelRemotePortForwards', () => {
    it('cancels only remote port forwards before disconnect', async () => {
        const stopped: Array<[string, number]> = []
        const ssh = {
            async stopForwardingTCPPort (host: string, port: number): Promise<void> {
                stopped.push([host, port])
            },
        }

        const cancelled = await cancelRemotePortForwards(ssh, [
            { type: 'Local', host: '127.0.0.1', port: 8000 },
            { type: 'Dynamic', host: '127.0.0.1', port: 1080 },
            { type: 'Remote', host: '127.0.0.1', port: 47890 },
            { type: 'Remote', host: '0.0.0.0', port: 9000 },
        ])

        assert.deepEqual(stopped, [
            ['127.0.0.1', 47890],
            ['0.0.0.0', 9000],
        ])
        assert.equal(cancelled.length, 2)
    })

    it('reports errors per port without blocking other cancellations', async () => {
        const stopped: number[] = []
        const errors: Array<[number, unknown]> = []
        const ssh = {
            async stopForwardingTCPPort (_host: string, port: number): Promise<void> {
                if (port === 47890) {
                    throw new Error('RequestDenied')
                }
                stopped.push(port)
            },
        }

        await cancelRemotePortForwards(
            ssh,
            [
                { type: 'Remote', host: '127.0.0.1', port: 47890 },
                { type: 'Remote', host: '127.0.0.1', port: 47891 },
            ],
            {
                onError: (port, error) => errors.push([port.port, (error as Error).message]),
            },
        )

        assert.deepEqual(stopped, [47891])
        assert.deepEqual(errors, [[47890, 'RequestDenied']])
    })

    it('stops waiting when cancellation exceeds the timeout', async t => {
        let settled = false
        let release = (): void => {
            settled = true
        }
        t.after(() => release())

        const ssh = {
            stopForwardingTCPPort (): Promise<void> {
                return new Promise<void>(resolve => {
                    release = () => {
                        settled = true
                        resolve()
                    }
                })
            },
        }

        const started = Date.now()
        const cancelled = await cancelRemotePortForwards(
            ssh,
            [{ type: 'Remote', host: '127.0.0.1', port: 47890 }],
            { timeoutMs: 25 },
        )

        assert.equal(cancelled.length, 1)
        assert.equal(settled, false)
        assert.ok(Date.now() - started < 500)
    })
})
