import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rmdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { agentHoldsKey, parseAgentIdentities, requestAgentIdentities } from '../src/session/agentIdentities.ts'
import type { AgentIdentityStream } from '../src/session/agentIdentities.ts'

const keyBlob = () => {
    const raw = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
    return Buffer.concat([string(Buffer.from('ssh-ed25519')), string(raw)])
}
function string (value: Buffer): Buffer {
    const size = Buffer.alloc(4)
    size.writeUInt32BE(value.length)
    return Buffer.concat([size, value])
}
function reply (keys: { blob: Buffer, comment: string }[]): Buffer {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(keys.length)
    return Buffer.concat([Buffer.from([12]), count, ...keys.flatMap(k => [string(k.blob), string(Buffer.from(k.comment))])])
}

test('lists 500 public identities without depending on unique or nonempty comments', () => {
    const keys = Array.from({ length: 500 }, (_, i) => ({ blob: keyBlob(), comment: i % 2 ? 'same name' : '' }))
    const parsed = parseAgentIdentities(reply(keys))
    assert.equal(parsed.length, 500)
    assert.equal(parsed[0].comment, '')
    assert.equal(parsed[1].comment, 'same name')
    assert.notEqual(parsed[1].fingerprint, parsed[3].fingerprint)
    assert.equal(parsed[0].publicKey, `ssh-ed25519 ${keys[0].blob.toString('base64')}`)
})

test('rejects failures, truncated replies, excessive counts and trailing data', () => {
    assert.throws(() => parseAgentIdentities(Buffer.from([5])))
    const valid = reply([{ blob: keyBlob(), comment: 'key' }])
    for (let length = 0; length < valid.length; length++) {
        assert.throws(() => parseAgentIdentities(valid.subarray(0, length)))
    }
    assert.throws(() => parseAgentIdentities(Buffer.concat([valid, Buffer.from([0])])))
    const huge = Buffer.from([12, 255, 255, 255, 255])
    assert.throws(() => parseAgentIdentities(huge))
    const invalidType = Buffer.from(keyBlob())
    invalidType[4] |= 0x80
    assert.throws(() => parseAgentIdentities(reply([{ blob: invalidType, comment: '' }])), /key type/)
})

test('matches a held key by its blob, ignoring comments', () => {
    const [held, other] = parseAgentIdentities(reply([{ blob: keyBlob(), comment: 'a' }, { blob: keyBlob(), comment: 'b' }]))
    assert.equal(agentHoldsKey([held], `${held.publicKey} user@host`), true)
    assert.equal(agentHoldsKey([held], other.publicKey), false)
    assert.equal(agentHoldsKey([held], 'invalid'), false)
})

function stream () {
    let observer: Parameters<AgentIdentityStream['data$']['subscribe']>[0]
    let closed = 0, unsubscribed = 0
    const writes: Buffer[] = []
    const connection: AgentIdentityStream = {
        data$: { subscribe (value) { observer = value; return { unsubscribe () { unsubscribed++ } } } },
        async write (data) { writes.push(data) },
        async close () { closed++ },
    }
    return { connection, writes, data: (data: Buffer) => observer.next(data), end: () => observer.complete(),
        get closed () { return closed }, get unsubscribed () { return unsubscribed } }
}
const connected = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }

test('reads fragmented frames and sends only the standard list request', async () => {
    const agent = stream()
    const pending = requestAgentIdentities(async () => agent.connection)
    await connected()
    const payload = reply([{ blob: keyBlob(), comment: 'key' }])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(payload.length)
    const frame = Buffer.concat([size, payload])
    for (const byte of frame) agent.data(Buffer.from([byte]))
    assert.equal((await pending).length, 1)
    assert.deepEqual(agent.writes, [Buffer.from([0, 0, 0, 1, 11])])
    assert.equal(agent.closed, 1)
    assert.equal(agent.unsubscribed, 1)
})

test('closes on a truncated stream, an oversized frame or an agent failure', async () => {
    for (const data of [Buffer.from([255, 255, 255, 255]), Buffer.from([0, 0, 0, 1, 5]), Buffer.from([0, 0])]) {
        const agent = stream()
        const pending = requestAgentIdentities(async () => agent.connection)
        const rejected = assert.rejects(pending)
        await connected()
        agent.data(data)
        if (data.length === 2) agent.end()
        await rejected
        assert.equal(agent.closed, 1)
    }
})

test('reads large fragmented identity lists and rejects bytes beyond the announced frame', async () => {
    const agent = stream()
    const pending = requestAgentIdentities(async () => agent.connection)
    await connected()
    const payload = reply(Array.from({ length: 500 }, () => ({ blob: keyBlob(), comment: 'same name' })))
    const frame = Buffer.concat([Buffer.alloc(4), payload])
    frame.writeUInt32BE(payload.length)
    for (let offset = 0; offset < frame.length; offset += 7) agent.data(frame.subarray(offset, offset + 7))
    assert.equal((await pending).length, 500)
    assert.equal(agent.closed, 1)

    const malformed = stream()
    const rejected = requestAgentIdentities(async () => malformed.connection)
    const checked = assert.rejects(rejected, /length/)
    await connected()
    malformed.data(Buffer.concat([frame, Buffer.from([0])]))
    await checked
    assert.equal(malformed.closed, 1)
})

test('closes a connection that arrives after the request timeout without writing to it', async () => {
    const agent = stream()
    let connect: (value: AgentIdentityStream) => void = () => undefined
    const pending = requestAgentIdentities(() => new Promise(resolve => { connect = resolve }), 5)
    await assert.rejects(pending, /timed out/)
    connect(agent.connection)
    await connected()
    assert.equal(agent.closed, 1)
    assert.equal(agent.writes.length, 0)
})

test('lists identities through the native agent transport without signing', { timeout: 10000 }, async t => {
    const russh = createRequire(new URL('../../app/package.json', import.meta.url))('russh')
    const directory = await mkdtemp(join(tmpdir(), 'tabby-agent-'))
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\tabby-agent-test-${process.pid}-${Date.now()}` : join(directory, 'agent.sock')
    const server = createServer()
    let requests = 0
    const clients = new Set<import('node:net').Socket>()
    server.on('connection', socket => {
        clients.add(socket)
        socket.on('close', () => clients.delete(socket))
        let received = Buffer.alloc(0)
        socket.on('data', data => {
            received = Buffer.concat([received, data])
            if (received.length < 5) return
            requests++
            assert.deepEqual(received, Buffer.from([0, 0, 0, 1, 11]))
            // A valid empty SSH_AGENT_IDENTITIES_ANSWER, split across transport reads.
            socket.write(Buffer.from([0, 0]))
            socket.write(Buffer.from([0, 5, 12, 0, 0, 0, 0]))
        })
    })
    server.listen(pipe)
    await once(server, 'listening')
    t.after(async () => {
        for (const socket of clients) socket.destroy()
        await new Promise<void>(resolve => server.close(() => resolve()))
        await rmdir(directory)
    })
    const spec = { kind: process.platform === 'win32' ? 'named-pipe' : 'unix-socket', path: pipe }
    const identities = await requestAgentIdentities(() => russh.SSHAgentStream.connect(spec))
    assert.deepEqual(identities, [])
    assert.equal(requests, 1)
})
