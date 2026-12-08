import test from 'node:test'
import assert from 'node:assert/strict'
import { ConfigProxy } from '../src/services/configProxy'

function makeDefaults (overrides: Record<string, any> = {}) {
    return {
        options: {
            host: '',
            port: 22,
            user: 'root',
            privateKeys: overrides.privateKeys ?? [],
            forwardedPorts: overrides.forwardedPorts ?? [],
            scripts: overrides.scripts ?? [],
            env: { __nonStructural: true, ...(overrides.env ?? {}) },
            algorithms: {
                kex: overrides.kex ?? ['diffie-hellman-group14-sha256', 'curve25519-sha256'],
                cipher: overrides.cipher ?? ['aes128-ctr', 'aes256-gcm@openssh.com'],
            },
        },
    }
}

test('reading array and __nonStructural defaults does not copy them into the stored object', () => {
    const stored: any = { options: { host: 'example.com', port: 22, user: 'alice' } }
    const proxy: any = new ConfigProxy(stored, makeDefaults())

    assert.deepEqual([...proxy.options.privateKeys], [])
    assert.deepEqual([...proxy.options.forwardedPorts], [])
    assert.deepEqual([...proxy.options.scripts], [])
    assert.deepEqual([...proxy.options.algorithms.kex], ['diffie-hellman-group14-sha256', 'curve25519-sha256'])
    assert.deepEqual({ ...proxy.options.env }, {})
    assert.equal('__nonStructural' in proxy.options.env, false)

    assert.deepEqual(stored, { options: { host: 'example.com', port: 22, user: 'alice' } })
})

test('unread and read-only default keys follow later default updates via __setDefaults and new proxies', () => {
    const stored: any = { options: { host: 'example.com', user: 'alice' } }
    const proxy: any = new ConfigProxy(stored, makeDefaults())

    // Simulate connecting once: read defaults without modifying them
    assert.deepEqual([...proxy.options.privateKeys], [])
    assert.deepEqual([...proxy.options.algorithms.kex], ['diffie-hellman-group14-sha256', 'curve25519-sha256'])

    // Update defaults (e.g. user adds a default key and removes a kex algorithm)
    const updatedDefaults = makeDefaults({
        privateKeys: ['~/.ssh/id_ed25519'],
        kex: ['curve25519-sha256', 'mlkem768x25519-sha256'],
    })
    proxy.__setDefaults(updatedDefaults)

    assert.deepEqual([...proxy.options.privateKeys], ['~/.ssh/id_ed25519'])
    assert.deepEqual([...proxy.options.algorithms.kex], ['curve25519-sha256', 'mlkem768x25519-sha256'])
    assert.deepEqual(stored, { options: { host: 'example.com', user: 'alice' } })

    // A fresh proxy over the same stored profile also sees the updated defaults
    const freshProxy: any = new ConfigProxy<any>(stored, updatedDefaults)
    assert.deepEqual([...freshProxy.options.privateKeys], ['~/.ssh/id_ed25519'])
    assert.deepEqual([...freshProxy.options.algorithms.kex], ['curve25519-sha256', 'mlkem768x25519-sha256'])
})

test('in-place mutation on a default array materializes only that key into the stored object', () => {
    const stored: any = { options: { host: 'example.com' } }
    const proxy: any = new ConfigProxy(stored, makeDefaults())

    proxy.options.privateKeys.push('~/.ssh/custom_key')
    proxy.options.algorithms.kex.splice(0, 1)

    assert.deepEqual(stored, {
        options: {
            host: 'example.com',
            privateKeys: ['~/.ssh/custom_key'],
            algorithms: {
                kex: ['curve25519-sha256'],
            },
        },
    })
    // Untouched sibling keys still follow default updates
    proxy.__setDefaults(makeDefaults({
        privateKeys: ['~/.ssh/default_key'],
        cipher: ['chacha20-poly1305@openssh.com'],
    }))
    assert.deepEqual([...proxy.options.privateKeys], ['~/.ssh/custom_key'])
    assert.deepEqual([...proxy.options.algorithms.cipher], ['chacha20-poly1305@openssh.com'])
})

test('in-place mutation on a __nonStructural object and nested default elements persists to stored object', () => {
    const stored: any = { options: { host: 'example.com' } }
    const defaults = makeDefaults({
        forwardedPorts: [{ host: '127.0.0.1', port: 8080 }],
        env: { LANG: 'en_US.UTF-8' },
    })
    const proxy: any = new ConfigProxy(stored, defaults)

    // Reading does not mutate stored
    assert.equal(proxy.options.env.LANG, 'en_US.UTF-8')
    assert.equal(proxy.options.forwardedPorts[0].port, 8080)
    assert.deepEqual(stored, { options: { host: 'example.com' } })

    // Mutating nested fields materializes them
    proxy.options.env.FOO = 'bar'
    proxy.options.forwardedPorts[0].host = '0.0.0.0'

    assert.deepEqual(stored, {
        options: {
            host: 'example.com',
            env: { LANG: 'en_US.UTF-8', FOO: 'bar' },
            forwardedPorts: [{ host: '0.0.0.0', port: 8080 }],
        },
    })
    // Defaults object itself was not mutated
    assert.equal(defaults.options.forwardedPorts[0].host, '127.0.0.1')
    assert.equal('FOO' in defaults.options.env, false)
})

test('repeated reads of an unset default return a stable reference until defaults change', () => {
    const stored: any = { options: { host: 'example.com' } }
    const proxy: any = new ConfigProxy(stored, makeDefaults())

    const first = proxy.options.privateKeys
    const second = proxy.options.privateKeys
    assert.equal(first, second)

    proxy.__setDefaults(makeDefaults({ privateKeys: ['~/.ssh/new_key'] }))
    const afterUpdate = proxy.options.privateKeys
    assert.notEqual(afterUpdate, first)
    assert.deepEqual([...afterUpdate], ['~/.ssh/new_key'])
})

test('__cleanup removes keys equal to defaults and drops empty structural parents', () => {
    const stored: any = {
        options: {
            host: 'example.com',
            privateKeys: [],
            env: {},
            algorithms: {
                kex: ['diffie-hellman-group14-sha256', 'curve25519-sha256'],
            },
        },
    }
    const proxy: any = new ConfigProxy(stored, makeDefaults())
    proxy.__cleanup()

    assert.deepEqual(stored, { options: { host: 'example.com' } })
})
