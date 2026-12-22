import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import net from 'node:net'
import { after, before, beforeEach, describe, it } from 'node:test'
import { Subject } from 'rxjs'

// The real tracker, spawn patch and socket, with Tabby itself stubbed: its packages only load inside Electron
const TABBY_STUBS: Record<string, string> = {
    'tabby-core': 'export class SplitTabComponent {}',
    'tabby-terminal': 'export class BaseTerminalTabComponent {}',
}
nodeModule.registerHooks({
    resolve: (name, context, next) => name in TABBY_STUBS
        ? { url: `data:text/javascript,${encodeURIComponent(TABBY_STUBS[name])}`, format: 'module', shortCircuit: true }
        : next(name, context),
})

const METHODS = ['get', 'report', 'prompt', 'focus', 'wait']
const NEED_AGENT = METHODS.filter(m => m !== 'report')

let server: net.Server
let tracker: any
let pty: any

interface Pane { id: string, token: string, typed: string[], terminal: any }

before(async () => {
    const createServer = net.createServer
    net.createServer = (...args: any[]) => server = (createServer as any)(...args)
    nodeModule.syncBuiltinESMExports()
    const element = { textContent: '' }
    Object.assign(globalThis, {
        window: globalThis,
        __dirname: '/nonexistent/dist',
        document: { head: { appendChild: () => null }, createElement: () => element, hasFocus: () => true },
    })
    const { AgentTracker } = await import('../src/tracker.ts')
    pty = { spawn: async () => ({}) }
    tracker = new AgentTracker(
        { activeTabChange$: new Subject(), tabsChanged$: new Subject(), ready$: new Subject(), tabs: [], selectTab: () => null } as any,
        { changed$: new Subject(), store: { agents: { enabled: {}, colors: {} } } } as any,
        { run: (f: () => unknown) => f() } as any,
        { windowFocused$: new Subject(), bringToFront: () => null } as any,
        pty,
        { create: () => ({ error: assert.fail, warn: () => null }) } as any,
    )
    if (!server.listening) {
        await new Promise(resolve => server.once('listening', resolve))
    }
})

after(() => server.close())

beforeEach(() => [...tracker.panes.keys()].forEach(t => tracker.remove(t)))

function open (session: any): { terminal: any, typed: string[] } {
    const typed: string[] = []
    const terminal = { session, title: 'shell', icon: null, color: null, sendInput: (s: string) => typed.push(s) }
    tracker.add(terminal)
    return { terminal, typed }
}

/** A local tab, with the credentials its shell finds in the environment */
async function openLocal (): Promise<Pane> {
    const options: any = { env: {} }
    const proxy = await pty.spawn('sh', [], options)
    return { ...open({ pty: proxy }), id: options.env.TABBY_AGENT_PANE, token: options.env.TABBY_AGENT_TOKEN }
}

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
