import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setImmediate, setTimeout } from 'node:timers/promises'
import ts from 'typescript'
import * as authMethodSelection from '../src/session/authMethodSelection.ts'

// ssh.ts imports Angular components and the native russh module, which only load inside Electron. As in
// sshMultiplexer.test.ts, the source is transpiled and evaluated with stand-ins for what it imports.
const require = createRequire(import.meta.url)
const { Subject } = require('rxjs')

// Stands in for a module whose exports are only passed around, e.g. to injector.get()
const names: any = new Proxy({}, { get: (_, name) => name })

function compile (path: string): (imports: Record<string, any>) => any {
    const compiled = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, experimentalDecorators: true,
    } }).outputText
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const evaluate = new Function('require', 'module', 'exports', compiled)
    return imports => {
        const module: { exports: any } = { exports: {} }
        evaluate((name: string) => imports[name] ?? (name.startsWith('.') ? names : require(name)), module, module.exports)
        return module.exports
    }
}

const loadSession = compile('../src/session/ssh.ts')
const loadMultiplexer = compile('../src/services/sshMultiplexer.service.ts')
const loadTab = compile('../src/components/sshTab.component.ts')

function create (options: Record<string, any> = {}) {
    const connection = { closed: false, answers: [] as string[], disconnect$: new Subject() }

    // What start() has set off so far. A test can hold it up at one of these steps.
    const steps: string[] = []
    const holds = new Map<string, { reach: () => void, resumed: Promise<void> }>()
    const at = async (step: string, value?: any) => {
        steps.push(step)
        holds.get(step)?.reach()
        await holds.get(step)?.resumed
        return value
    }
    const holdAt = (step: string) => {
        let resume = () => { }
        const resumed = new Promise<void>(resolve => { resume = resolve })
        const reached = new Promise<void>(resolve => holds.set(step, { reach: resolve, resumed }))
        return { reached, resume }
    }

    // russh runs one request at a time, a disconnect included
    let lastRequest = Promise.resolve()
    let awaitingAnswer = false
    const request = (run: () => any) => {
        const result = lastRequest.then(run)
        lastRequest = result.catch(() => null)
        return result
    }

    class Client {
        disconnect$ = connection.disconnect$
        protected usable = true

        disconnect (): Promise<void> {
            this.usable = false
            return request(() => {
                // russh drops a disconnect that arrives while it waits for a keyboard-interactive answer
                if (!awaitingAnswer && !connection.closed) {
                    connection.closed = true
                    connection.disconnect$.next()
                }
            })
        }
    }

    class AuthenticatedSSHClient extends Client {
        tcpChannelOpen$ = new Subject()
        x11ChannelOpen$ = new Subject()
        agentChannelOpen$ = new Subject()
    }

    class SSHClient extends Client {
        banner$ = new Subject()

        static async connect (_transport: any, verifyHostKey: (key: any) => Promise<boolean>) {
            await at('receive the host key')
            if (!await verifyHostKey({ algorithm: () => 'ssh-ed25519', fingerprint: () => 'SHA256:test', bytes: () => Buffer.from('key') })) {
                throw new Error('UnknownKey')
            }
            return at('connect', new SSHClient())
        }

        async authenticateNone () {
            this.assertUsable()
            return { remainingMethods: ['password', 'keyboard-interactive'] }
        }

        async authenticateWithPassword (_username: string, password: string) {
            this.assertUsable()
            return request(async () => {
                await at('send the password')
                return password === 'right' ? new AuthenticatedSSHClient() : { remainingMethods: [] }
            })
        }

        async startKeyboardInteractiveAuthentication () {
            this.assertUsable()
            return request(async () => {
                await at('ask for prompts')
                awaitingAnswer = true
                return { state: 'infoRequest', name: '', instructions: '', prompts: () => [{ prompt: 'Password: ', echo: false }] }
            })
        }

        async continueKeyboardInteractiveAuthentication (answers: string[]) {
            this.assertUsable()
            return request(() => {
                awaitingAnswer = false
                connection.answers.push(...answers)
                return answers[0] === 'right' ? new AuthenticatedSSHClient() : { state: 'failure', remainingMethods: [] }
            })
        }

        private assertUsable (): void {
            if (!this.usable) {
                throw new Error('Object has been destructed')
            }
        }
    }

    const services = {
        ConfigService: { store: { ssh: { verifyHostKeys: true } } },
        FileProvidersService: { retrieveFile: () => at('read a private key', Buffer.from('key')) },
        LogService: { create: () => ({ info: () => null, warn: () => null, error: () => null }) },
        NgbModal: { open: (component: string) => ({ componentInstance: {}, result: at(`open ${component}`, { value: 'right' }) }) },
        PasswordStorageService: {
            loadPassword: () => at('load the password', null),
            savePassword: () => at('save the password'),
            deletePassword: () => at('delete the password'),
        },
        SSHKnownHostsService: { getFor: () => null },
        TranslateService: { instant: (x: string) => x },
    }

    const { SSHSession } = loadSession({
        '@angular/core': names,
        '@biesbjerg/ngx-translate-extract-marker': names,
        '@ng-bootstrap/ng-bootstrap': names,
        'mz/fs': names,
        russh: {
            SSHClient,
            AuthenticatedSSHClient,
            SshTransport: { newSocket: () => at('create the transport') },
            parsePublicKey: () => { throw new Error('Not a public key') },
        },
        'strip-ansi': { default: (x: string) => x, __esModule: true },
        'tabby-core': names,
        '../api': { AutoPrivateKeyLocator: 'AutoPrivateKeyLocator', PortForwardType: { Local: 'Local' }, SSHAlgorithmType: {} },
        './authMethodSelection': authMethodSelection,
        './forwards': { ForwardedPort: class {
            startLocalListener = () => at('forward a port')
            stopLocalListener = () => null
        } },
    })
    const profile = { name: 'test', options: {
        host: 'test.invalid', port: 22, user: 'test', auth: 'password', privateKeys: [],
        algorithms: new Proxy({}, { get: () => [] }), forwardedPorts: [{ type: 'Local' }], ...options,
    } }
    const session = new SSHSession({ get: (name: string, fallback?: any) => (services as any)[name] ?? fallback }, profile)
    session.keyboardInteractivePrompt$.subscribe(() => at('show a keyboard-interactive prompt'))
    return { session, profile, connection, steps, holdAt }
}

const destroyedError = /SSH session was destroyed while connecting/

test('connects, forwards the ports and opens', async () => {
    const { session, connection, steps } = create({ password: 'right' })
    await session.start()
    assert.equal(steps.at(-1), 'forward a port')
    assert.equal(session.open, true)
    assert.equal(session.isReusable, true)
    assert.equal(connection.closed, false)
})

for (const [step, options] of [
    ['read a private key', { auth: 'publicKey', privateKeys: ['key'] }],
    ['create the transport', {}],
    ['receive the host key', {}],
    ['open HostKeyPromptModalComponent', {}],
    ['connect', {}],
    ['open PromptModalComponent', { user: '' }],
    ['load the password', {}],
    ['send the password', { password: 'right' }],
    ['send the password', { password: 'wrong' }],
    ['open PromptModalComponent', {}],
    ['ask for prompts', { auth: 'keyboardInteractive', password: 'saved' }],
    ['show a keyboard-interactive prompt', { auth: 'keyboardInteractive', password: 'saved' }],
] as [string, Record<string, any>][]) {
    test(`goes no further when destroyed at this step: ${step} ${JSON.stringify(options)}`, { timeout: 5000 }, async () => {
        const { session, connection, steps, holdAt } = create(options)
        const hold = holdAt(step)
        const started = assert.rejects(session.start(), destroyedError)
        await hold.reached
        await setImmediate()
        const stepsBefore = [...steps]
        const destroying = session.destroy()
        hold.resume()
        await Promise.all([started, destroying])
        await setImmediate()
        assert.equal(session.open, false)
        assert.equal(connection.closed, steps.includes('connect'))
        assert.deepEqual(connection.answers, [])
        // A connection that was being made can still complete, but nothing may come of it
        assert.deepEqual(steps.filter(x => x !== 'connect'), stepsBefore.filter(x => x !== 'connect'))
    })
}

test('reports a server that hangs up on a login attempt as a rejection', async () => {
    const { session, connection, steps, holdAt } = create({ password: 'wrong' })
    const hold = holdAt('send the password')
    const started = assert.rejects(session.start(), /Authentication rejected/)
    await hold.reached
    connection.disconnect$.next()
    // The session then destroys itself from a timer, which can run before the attempt returns
    await setTimeout(10)
    hold.resume()
    await started
    assert.equal(steps.at(-1), 'delete the password')
    assert.equal(session.open, false)
})

test('disconnects when destroyed after a keyboard-interactive login', async () => {
    const { session, connection } = create({ auth: 'keyboardInteractive' })
    session.keyboardInteractivePrompt$.subscribe((prompt: any) => {
        prompt.responses[0] = 'right'
        prompt.respond()
    })
    await session.start()
    assert.equal(session.open, true)
    await session.destroy()
    assert.equal(connection.closed, true)
})

test('fails at once when started after destroy()', async () => {
    const { session, steps } = create({ auth: 'publicKey', privateKeys: ['key'] })
    await session.destroy()
    await assert.rejects(session.start(), destroyedError)
    assert.deepEqual(steps, [])
})

test('ignores a second destroy()', async () => {
    const { session, connection } = create({ password: 'right' })
    await session.start()
    let destroyed = 0, disconnected = 0
    session.willDestroy$.subscribe(() => destroyed++)
    connection.disconnect$.subscribe(() => disconnected++)
    await session.destroy()
    // Otherwise a second disconnect would go unnoticed
    connection.closed = false
    await session.destroy()
    assert.equal(destroyed, 1)
    assert.equal(disconnected, 1)
})

test('the multiplexer does not keep a destroyed session', async () => {
    const { SSHMultiplexerService } = loadMultiplexer({ '@angular/core': { Injectable: () => (value: any) => value } })
    const multiplexer = new SSHMultiplexerService({ getConfigProxyForProfile: (value: any) => value })

    const connecting = create({ password: 'right' })
    const hold = connecting.holdAt('connect')
    const started = connecting.session.start().catch(() => null)
    await hold.reached
    await connecting.session.destroy()
    hold.resume()
    await started
    await multiplexer.addSession(connecting.session)
    assert.equal(await multiplexer.getSession(connecting.profile), null)

    const connected = create({ password: 'right' })
    await connected.session.start()
    await connected.session.destroy()
    connected.session.open = true
    await multiplexer.addSession(connected.session)
    assert.equal(await multiplexer.getSession(connected.profile), null)
})

function createTab (session: any, profile: any) {
    const destroyed = new Subject()
    const sessions: any[] = []
    const { SSHTabComponent } = loadTab({
        '@angular/core': { Component: () => (value: any) => value, HostListener: () => () => null },
        '@biesbjerg/ngx-translate-extract-marker': { marker: (x: string) => x },
        '@ng-bootstrap/ng-bootstrap': names,
        russh: names,
        'tabby-core': names,
        'tabby-terminal': {
            BaseTerminalTabComponent: { template: '', styles: [], animations: [] },
            ConnectableTerminalTabComponent: class {
                destroyed$ = destroyed
                sessionChanged$ = new Subject()
                frontend: any = {}
                profile = profile
                translate = { instant: (x: string) => x }
                attachSessionHandler = () => null
                write = () => null
                startSpinner = () => null
                stopSpinner = () => null
                async initializeSession () { }
            },
        },
        '../session/ssh': { SSHSession: class {
            constructor () {
                sessions.push(session)
                return session
            }
        } },
        './sshTab.component.pug': '',
        './sshTab.component.scss': '',
    })
    const tab = new SSHTabComponent({}, {}, {}, {}, { getSession: async () => null, addSession: async () => null })
    const close = () => {
        tab.frontend = undefined
        destroyed.next()
        destroyed.complete()
    }
    return { tab, sessions, close }
}

test('closing a tab destroys the session it is still connecting, and does not try again', async () => {
    const { session, profile, connection, holdAt } = create({ password: 'right' })
    const { tab, sessions, close } = createTab(session, profile)
    const hold = holdAt('connect')
    const initialized = tab.initializeSession()
    await hold.reached
    close()
    hold.resume()
    await initialized
    await setImmediate()
    assert.equal(connection.closed, true)
    assert.equal(sessions.length, 1)
})

test('a tab that is closed before its session starts never connects', async () => {
    const { session, profile, steps } = create({ password: 'right' })
    const { tab, close } = createTab(session, profile)
    const initialized = tab.initializeSession()
    close()
    await initialized
    assert.deepEqual(steps, [])
})

test('closing a tab leaves a connected session to the tabs that share it', async () => {
    const { session, profile } = create({ password: 'right' })
    const { tab, close } = createTab(session, profile)
    await tab.setupOneSession({}, profile)
    close()
    assert.equal(session.open, true)
})
