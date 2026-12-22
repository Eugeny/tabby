import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it } from 'node:test'
import { Pane, open, openLocal, tracker } from './harness.ts'

const METHODS = ['get', 'report', 'prompt', 'focus', 'wait']
const NEED_AGENT = METHODS.filter(m => m !== 'report')

async function openAgent (): Promise<Pane> {
    const p = await openLocal()
    assert.deepEqual(await call(p.token, 'report', p.id), {})
    return p
}

function call (token: unknown, method: string, pane?: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
        let buf = ''
        const req = { method, pane, token, agent: 'claude', state: 'idle', text: 'rm -rf /' }
        const conn = net.connect(tracker.socket, () => conn.write(JSON.stringify(req) + '\n'))
        conn.on('data', d => { buf += d })
        conn.on('error', reject)
        conn.on('end', () => resolve(JSON.parse(buf)))
    })
}

describe('socket access', () => {
    it('cannot reach a remote pane with any method, even one running an agent', async () => {
        const local = await openAgent()
        const { terminal, typed } = open({})
        const remote = tracker.panes.get(terminal)
        tracker.attach(remote, tracker.agents[0].manifest)
        for (const method of METHODS) {
            assert.deepEqual(await call(local.token, method, remote.id), { error: `no such pane: ${remote.id}` }, method)
        }
        assert.deepEqual((await call(local.token, 'list')).map((r: any) => r.pane), [local.id])
        assert.deepEqual(typed, [])
    })

    it('only accepts report on a local pane without an agent', async () => {
        const p = await openLocal()
        for (const method of NEED_AGENT) {
            assert.deepEqual(await call(p.token, method, p.id), { error: `no such pane: ${p.id}` }, method)
        }
        assert.deepEqual(await call(p.token, 'list'), [])
        assert.deepEqual(p.typed, [])
        assert.deepEqual(await call(p.token, 'report', p.id), {})
        for (const method of NEED_AGENT) {
            assert.equal((await call(p.token, method, p.id)).error, undefined, method)
        }
        assert.match(p.typed[0], /rm -rf/)
    })

    it('does not let one pane drive or see another', async () => {
        const a = await openAgent()
        const b = await openAgent()
        assert.notEqual(a.token, b.token)
        for (const method of METHODS) {
            assert.deepEqual(await call(a.token, method, b.id), { error: `no such pane: ${b.id}` }, method)
        }
        assert.deepEqual((await call(a.token, 'list')).map((r: any) => r.pane), [a.id])
        assert.deepEqual(b.typed, [])
    })

    it('rejects ids that are not strings', async () => {
        const p = await openAgent()
        for (const id of [undefined, null, 0, [p.id], { id: p.id }]) {
            assert.match((await call(p.token, 'prompt', id)).error, /^no such pane/)
        }
        assert.deepEqual(p.typed, [])
    })

    it('refuses unknown tokens and those of closed panes', async () => {
        const p = await openAgent()
        assert.deepEqual(await call(undefined, 'list'), { error: 'unauthorized' })
        assert.deepEqual(await call('0'.repeat(p.token.length), 'list'), { error: 'unauthorized' })
        tracker.remove(p.terminal)
        assert.deepEqual(await call(p.token, 'get', p.id), { error: 'unauthorized' })
    })
})
