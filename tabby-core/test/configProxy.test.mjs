import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import deepClone from 'clone-deep'
import deepEqual from 'deep-equal'
import ts from 'typescript'

// The services import the whole Angular app, so take only the needed declarations out of them
function load (file, picked, result, bindings = {}) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const code = picked(ast).map(x => x.getText(ast).replace(/^export /, '')).join('\n')
    const { outputText } = ts.transpileModule(result(code), {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    })
    return new Function(...Object.keys(bindings), outputText)(...Object.values(bindings))
}

const ConfigProxy = load(
    '../src/services/config.service.ts',
    ast => ast.statements.filter(n => ['isStructuralMember', 'isNonStructuralObjectMember', 'ConfigProxy'].includes(n.name?.text)),
    code => `${code}; return ConfigProxy`,
    { deepClone, deepEqual },
)

// Same result as configMerge() for the plain data used here
const configMerge = (a, b) => {
    const result = { ...a }
    for (const [k, v] of Object.entries(b)) {
        const mergeable = [v, a[k]].every(x => x instanceof Object && !Array.isArray(x))
        result[k] = mergeable ? configMerge(a[k], v) : v
    }
    return result
}

const METHODS = [
    'providerForProfile', 'getConfigProxyForProfile', 'refreshConfigProxyForProfile',
    'getProviderDefaults', 'getProfileDefaults', 'getProviderProfileGroupDefaults',
]
const Probe = load(
    '../src/services/profiles.service.ts',
    ast => ast.statements.find(n => n.name?.text === 'ProfilesService').members.filter(n => METHODS.includes(n.name?.getText(ast))),
    code => `class Probe { ${code} }; return Probe`,
    { ConfigProxy, configMerge },
)

const groupScript = { expect: '', send: 'group' }
const hostScript = { expect: '', send: 'host' }

function setup (options = {}, groupOptions = {}) {
    const profile = { id: 'p', type: 'ssh', group: 'g', options: { host: 'example.com', ...options } }
    const group = { id: 'g', name: 'Group', defaults: { ssh: { options: groupOptions } } }
    const service = Object.assign(new Probe(), {
        profileDefaults: { id: '', type: '', name: '', group: '', options: {} },
        profileProviders: [{
            id: 'ssh',
            configDefaults: {
                options: { host: '', scripts: [], forwardedPorts: [], algorithms: { kex: ['a', 'b'] }, env: { __nonStructural: true } },
            },
        }],
        config: { store: { profileDefaults: {}, groups: [group] } },
    })
    return { profile, group, service, open: () => service.getConfigProxyForProfile(profile) }
}

function readAll ({ options }) {
    return JSON.stringify([options.scripts, options.forwardedPorts, options.algorithms.kex, options.env])
}

test('reading inherited lists does not store them in the profile', () => {
    const { profile, open } = setup({}, { scripts: [groupScript] })
    readAll(open())
    assert.deepEqual(profile.options, { host: 'example.com', algorithms: {} })
})

test('a profile that was already used gets later group changes', () => {
    const { group, service, open } = setup()
    const opened = open()
    readAll(opened)

    group.defaults.ssh.options = { scripts: [groupScript], algorithms: { kex: ['b'] }, env: { A: '1' } }
    for (const proxy of [open(), service.refreshConfigProxyForProfile(opened)]) {
        assert.deepEqual(proxy.options.scripts, [groupScript])
        assert.deepEqual(proxy.options.algorithms.kex, ['b'])
        assert.deepEqual(proxy.options.env, { A: '1' })
    }

    group.defaults.ssh.options = { scripts: [] }
    assert.deepEqual(open().options.scripts, [])
})

test('own values win over the group, including an empty list', () => {
    for (const scripts of [[hostScript], []]) {
        const { profile, open } = setup({ scripts }, { scripts: [groupScript] })
        const proxy = open()
        assert.deepEqual(proxy.options.scripts, scripts)
        proxy.__cleanup()
        assert.deepEqual(profile.options.scripts, scripts)
    }
})

test('removing all inherited scripts in the editor is stored', () => {
    const { profile, open } = setup({}, { scripts: [groupScript] })
    const proxy = open()
    proxy.options.scripts = proxy.options.scripts.filter(() => false)
    proxy.__cleanup()
    assert.deepEqual(profile.options.scripts, [])
    assert.deepEqual(open().options.scripts, [])
})

test('lists changed in place in the editor are stored on cleanup', () => {
    const { profile, group, open } = setup({}, { scripts: [groupScript] })
    const proxy = open()
    assert.equal(proxy.options.forwardedPorts, proxy.options.forwardedPorts)
    proxy.options.forwardedPorts.push({ port: 8000 })
    proxy.options.scripts[0].send = 'changed'
    proxy.__cleanup()
    assert.deepEqual(profile.options.forwardedPorts, [{ port: 8000 }])
    assert.deepEqual(profile.options.scripts, [{ expect: '', send: 'changed' }])
    assert.equal(group.defaults.ssh.options.scripts[0].send, 'group')
})

test('saving an unchanged profile in the editor stores no inherited values', () => {
    const { profile, open } = setup({}, { scripts: [groupScript], env: { A: '1' } })
    const proxy = open()
    readAll(proxy)
    proxy.__cleanup()
    assert.deepEqual(profile.options, { host: 'example.com', algorithms: {} })
})

test('the main config still keeps in-place changes to a default list', () => {
    const real = {}
    const store = new ConfigProxy(real, { profiles: [], hotkeys: { profile: { __nonStructural: true } } })
    store.profiles.push({ id: 'p' })
    store.hotkeys.profile.p = ['Ctrl-P']
    assert.deepEqual(real, { profiles: [{ id: 'p' }], hotkeys: { profile: { p: ['Ctrl-P'] } } })
})
