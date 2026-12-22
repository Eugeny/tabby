import * as crypto from 'crypto'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'

/** Largest request accepted: prompts are short, so anything bigger is a mistake or abuse */
export const MAX_REQUEST = 1 << 20
/** Time a client gets to send its request; a `wait` may then take as long as it needs */
const REQUEST_TIMEOUT = 10_000

/** Returns the id of the pane a token was issued to, or undefined for an unknown token */
export type Authenticator = (token: unknown) => string|undefined
/** `caller` is the pane whose token the request carried */
export type Handler = (req: Record<string, any>, caller: string) => Promise<unknown>

/**
 * A per-window socket path. The random part keeps the name unguessable, so another process
 * cannot create it first and receive the requests (and the tokens) meant for this window.
 */
export function socketPath (): string {
    const name = `tabby-agents-${process.pid}-${crypto.randomBytes(8).toString('hex')}`
    return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`)
}

export function newToken (): string {
    return crypto.randomBytes(32).toString('hex')
}

function isRequest (value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function tokenMatches (expected: string, given: unknown): boolean {
    if (typeof given !== 'string' || given.length !== expected.length) {
        return false
    }
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))
}

/**
 * Serves one newline-terminated JSON request per connection and answers with one JSON line.
 * Requests must carry a pane's token: each shell gets its own in its environment, other processes do not.
 */
export function serve (socket: string, authenticate: Authenticator, handle: Handler, onError: (e: Error) => void): Promise<net.Server> {
    const server = net.createServer(conn => {
        let buf = ''
        const reply = (res: unknown) => conn.end(JSON.stringify(res ?? {}) + '\n')
        conn.setTimeout(REQUEST_TIMEOUT, () => conn.destroy())
        conn.on('error', () => null)
        conn.on('data', (chunk): void => {
            buf += chunk.toString()
            if (buf.length > MAX_REQUEST) {
                conn.removeAllListeners('data')
                reply({ error: 'request too large' })
                return
            }
            const end = buf.indexOf('\n')
            if (end < 0) {
                return
            }
            conn.removeAllListeners('data')
            conn.setTimeout(0)
            let req: unknown = null
            try {
                req = JSON.parse(buf.slice(0, end))
            } catch {
                reply({ error: 'malformed request' })
                return
            }
            const caller = isRequest(req) ? authenticate(req.token) : undefined
            if (!isRequest(req) || caller === undefined) {
                reply({ error: 'unauthorized' })
                return
            }
            delete req.token
            handle(req, caller)
                .catch(e => ({ error: e instanceof Error ? e.message : String(e) }))
                .then(reply)
        })
    })
    server.on('error', onError)
    return new Promise((resolve, reject) => {
        if (process.platform !== 'win32') {
            try { fs.unlinkSync(socket) } catch { }
        }
        server.once('error', reject)
        server.listen(socket, () => {
            server.off('error', reject)
            if (process.platform !== 'win32') {
                // Owner only; the token still guards the moment before this applies
                fs.chmodSync(socket, 0o600)
            }
            resolve(server)
        })
    })
}

/** The plugin's CLI launchers (tabby-agent.cmd, tabby-agent), next to the bundle in dist/ */
export function binDir (): string {
    return path.join(__dirname, '..', 'bin')
}

/**
 * Environment for a new shell: how to reach this window, and the CLI on PATH.
 * Appended, so it never shadows the user's own commands; Windows spells the key "Path".
 */
export function shellEnv (env: Record<string, string|undefined>, vars: Record<string, string>, bin = binDir()): Record<string, string|undefined> {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH'
    const current = env[key] ?? process.env[key] ?? ''
    const parts = current.split(path.delimiter).filter(Boolean)
    return { ...env, ...vars, [key]: parts.includes(bin) ? current : [...parts, bin].join(path.delimiter) }
}

/** npm marks only package.json "bin" entries executable; the sh launcher needs it too */
export function makeLauncherExecutable (bin = binDir()): void {
    if (process.platform !== 'win32') {
        try { fs.chmodSync(path.join(bin, 'tabby-agent'), 0o755) } catch { }
    }
}
