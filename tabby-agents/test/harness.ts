import assert from 'node:assert/strict'
import * as nodeModule from 'node:module'
import net from 'node:net'
import { after, before, beforeEach } from 'node:test'
import { Subject } from 'rxjs'

// The real tracker, spawn patch and socket, with Tabby itself stubbed: its packages only load inside Electron
const TABBY_STUBS: Record<string, string> = {
    'tabby-core': 'export class SplitTabComponent { getAllTabs () { return this.tabs } getFocusedTab () { return this.focused } }',
    'tabby-terminal': 'export class BaseTerminalTabComponent {}',
    'tabby-settings': 'export class SettingsTabProvider {}',
    'ngx-toastr': 'export class ToastrService {}',
    '@angular/platform-browser': 'export class DomSanitizer {}',
}
nodeModule.registerHooks({
    resolve: (name, context, next) => name in TABBY_STUBS
        ? { url: `data:text/javascript,${encodeURIComponent(TABBY_STUBS[name])}`, format: 'module', shortCircuit: true }
        : next(name, context),
})

export interface Pane { id: string, token: string, typed: string[], terminal: any }

let server: net.Server
export let tracker: any
export let pty: any
export let app: any
export let config: any
export let SplitTabComponent: any
export let BaseTerminalTabComponent: any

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
    SplitTabComponent = (await import('tabby-core')).SplitTabComponent
    BaseTerminalTabComponent = (await import('tabby-terminal')).BaseTerminalTabComponent
    const { AgentTracker } = await import('../src/tracker.ts')
    app = { activeTabChange$: new Subject(), tabsChanged$: new Subject(), ready$: new Subject(), tabs: [], activeTab: null, selectTab: () => null }
    config = { changed$: new Subject(), store: { agents: { enabled: {}, colors: { working: '#d29922', blocked: '#f85149', done: '#3fb950' } } } }
    pty = { spawn: async () => ({}) }
    tracker = new AgentTracker(
        app,
        config,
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

export function open (session: any): { terminal: any, typed: string[] } {
    const typed: string[] = []
    const terminal = Object.assign(new BaseTerminalTabComponent(), { session, title: 'shell', icon: null, color: null, sendInput: (s: string) => typed.push(s) })
    tracker.add(terminal)
    return { terminal, typed }
}

/** A local tab, with the credentials its shell finds in the environment */
export async function openLocal (): Promise<Pane> {
    const options: any = { env: {} }
    const proxy = await pty.spawn('sh', [], options)
    return { ...open({ pty: proxy }), id: options.env.TABBY_AGENT_PANE, token: options.env.TABBY_AGENT_TOKEN }
}
