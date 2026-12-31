import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'
import * as utils from '../src/utils.ts'

// The providers import Angular components, so everything but the core utils is stubbed
function loadProvider (file, className) {
    const { outputText } = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
    })
    const exports = {}
    new Function('require', 'exports', outputText)(() => ({
        ...utils,
        Injectable: () => cls => cls,
        QuickConnectProfileProvider: class {},
    }), exports)
    return exports[className].prototype
}

const providers = [
    { name: 'SSH', defaultPort: 22, provider: loadProvider('../../tabby-ssh/src/profiles.ts', 'SSHProfilesService') },
    { name: 'Telnet', defaultPort: 23, provider: loadProvider('../../tabby-telnet/src/profiles.ts', 'TelnetProfilesService') },
]

for (const { name, defaultPort, provider } of providers) {
    const parse = query => {
        const { host, port } = provider.quickConnect(query).options
        return { host, port }
    }

    test(`${name}: the port is optional`, () => {
        assert.deepEqual(parse('example.com'), { host: 'example.com', port: defaultPort })
        assert.deepEqual(parse('example.com:2222'), { host: 'example.com', port: 2222 })
        assert.deepEqual(parse('cafe:2222'), { host: 'cafe', port: 2222 })
        assert.deepEqual(parse('192.0.2.1:2222'), { host: '192.0.2.1', port: 2222 })
    })

    test(`${name}: the port is optional after an IPv6 address in brackets`, () => {
        assert.deepEqual(parse('[2001:db8::1]:2222'), { host: '2001:db8::1', port: 2222 })
        assert.deepEqual(parse('[2001:db8::1]'), { host: '2001:db8::1', port: defaultPort })
    })

    test(`${name}: an IPv6 address without brackets is not cut at the first colon`, () => {
        for (const host of ['::1', '2001:db8::1', '2001:DB8:0:0:0:0:0:1', 'fe80::1%eth0', '::ffff:192.0.2.1']) {
            assert.deepEqual(parse(host), { host, port: defaultPort })
        }
    })

    test(`${name}: the string made from a profile connects to the same address`, () => {
        for (const host of ['example.com', '192.0.2.1', '2001:db8::1']) {
            for (const port of [defaultPort, 2222]) {
                assert.deepEqual(parse(provider.intoQuickConnectString({ options: { host, port, user: 'root' } })), { host, port })
            }
        }
    })
}

test('SSH: the user name is kept in front of an IPv6 address', () => {
    for (const query of ['me@[2001:db8::1]', 'me@2001:db8::1']) {
        assert.deepEqual(providers[0].provider.quickConnect(query).options, { user: 'me', host: '2001:db8::1', port: 22 })
    }
})
