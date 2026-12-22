import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MAX_REQUEST, newToken, serve, socketPath, tokenMatches } from '../src/server.ts'

const socket = socketPath()
const token = newToken()
let server: net.Server
const seen: any[] = []
const callers: string[] = []

function send (raw: string): Promise<any> {
    return new Promise((resolve, reject) => {
        let buf = ''
        const conn = net.connect(socket, () => conn.write(raw))
        conn.on('data', d => { buf += d })
        conn.on('error', reject)
        conn.on('end', () => resolve(JSON.parse(buf)))
    })
}

before(async () => {
    server = await serve(socket, given => tokenMatches(token, given) ? 'p1' : undefined, async (req, caller) => {
        seen.push(req)
        callers.push(caller)
        return req.method === 'fail' ? Promise.reject(new Error('boom')) : [{ pane: 'p1', state: 'idle' }]
    }, () => null)
})

after(() => server.close())

describe('agent socket', () => {
    it('answers requests that carry the token, without passing the token on', async () => {
        assert.deepEqual(await send(JSON.stringify({ method: 'list', token }) + '\n'), [{ pane: 'p1', state: 'idle' }])
        assert.equal(seen.at(-1).token, undefined)
        assert.equal(callers.at(-1), 'p1')
    })

    it('refuses missing or wrong tokens and malformed or huge requests', async () => {
        const count = seen.length
        assert.deepEqual(await send('{"method":"prompt","pane":"p1","text":"rm -rf /"}\n'), { error: 'unauthorized' })
        assert.deepEqual(await send(JSON.stringify({ method: 'list', token: newToken() }) + '\n'), { error: 'unauthorized' })
        assert.deepEqual(await send('not json\n'), { error: 'malformed request' })
        assert.deepEqual(await send('[]\n'), { error: 'unauthorized' })
        assert.deepEqual(await send('x'.repeat(MAX_REQUEST + 10)), { error: 'request too large' })
        assert.equal(seen.length, count)
    })

    it('returns handler errors as messages', async () => {
        assert.deepEqual(await send(JSON.stringify({ method: 'fail', token }) + '\n'), { error: 'boom' })
    })

    it('is owner-only on Unix', { skip: process.platform === 'win32' }, () => {
        assert.equal(fs.statSync(socket).mode & 0o777, 0o600)
    })

    it('compares tokens safely', () => {
        assert.ok(tokenMatches(token, token))
        assert.ok(!tokenMatches(token, token.slice(1)))
        assert.ok(!tokenMatches(token, 42))
    })

    it('is reachable from the CLI with the environment Tabby gives its shells', async () => {
        const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'tabby-agent.js')
        const run = (env: Record<string, string>) => new Promise<{ code: number, out: string }>(resolve => execFile(
            process.execPath, [cli, 'list'], { env: { ...process.env, TABBY_AGENT_SOCK: socket, ...env } },
            (error, stdout, stderr) => resolve({ code: error ? 1 : 0, out: stdout + stderr }),
        ))
        const ok = await run({ TABBY_AGENT_TOKEN: token })
        assert.equal(ok.code, 0)
        assert.match(ok.out, /^p1\t\tidle\t/)
        const denied = await run({ TABBY_AGENT_TOKEN: 'wrong' })
        assert.equal(denied.code, 1)
        assert.match(denied.out, /unauthorized/)
    })
})
