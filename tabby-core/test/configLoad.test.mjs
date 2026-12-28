import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import yaml from 'js-yaml'
import { lastValueFrom, of } from 'rxjs'
import ts from 'typescript'

function loadMethods (file, className, names, bindings = {}) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const cls = ast.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === className)
    const methods = names.map(name => cls.members.find(n => n.name?.getText(ast) === name).getText(ast))
    const code = ts.transpileModule(`class Probe { ${methods.join('\n')} }; return Probe`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText
    return new Function(...Object.keys(bindings), code)(...Object.values(bindings))
}

const Service = loadMethods('../src/services/config.service.ts', 'ConfigService', ['load', 'save', 'maybeDecryptConfig', 'maybeEncryptConfig'], {
    yaml,
    lastValueFrom,
    LATEST_VERSION: 8,
    ConfigProxy: class { constructor (real) { return real } },
})

const encrypt = vault => ({ version: 1, contents: Buffer.from(JSON.stringify(vault)).toString('base64') })
const decrypt = stored => JSON.parse(Buffer.from(stored.contents, 'base64').toString())

/** A window with an encrypted config on disk that has one profile */
function fixture () {
    const vault = {
        store: null,
        unlock: async () => null,
        setStore: store => { vault.store = store },
        getPassphrase: () => vault.unlock(),
        load: async () => decrypt(vault.store),
        decrypt: async stored => decrypt(stored),
        encrypt: async content => encrypt(content),
    }
    const service = Object.assign(new Service(), {
        disk: yaml.dump({
            encrypted: true,
            vault: encrypt({ config: { version: 8, profiles: [{ name: 'server' }] }, secrets: ['password'] }),
        }),
        vault,
        ready$: of(true),
        platform: {
            loadConfig: async () => service.disk,
            saveConfig: async content => { service.disk = content },
            showMessageBox: async () => ({ response: 1 }),
            quit: () => null,
        },
        translate: { instant: x => x },
        migrate: () => null,
        emitChange: () => null,
    })
    return { service, vault, saved: () => decrypt(yaml.load(service.disk).vault) }
}

test('saving while the config is being decrypted keeps the settings', async () => {
    const { service, vault, saved } = fixture()
    await service.load()
    let unlock
    vault.unlock = () => new Promise(resolve => { unlock = resolve })

    // Another window has saved the config
    const loading = service.load()
    await new Promise(setImmediate)
    service.store.fontSize = 17
    await service.save()
    assert.deepEqual(saved(), { config: { version: 8, profiles: [{ name: 'server' }], fontSize: 17 }, secrets: ['password'] })

    unlock()
    await loading
    assert.deepEqual(service.store.profiles, [{ name: 'server' }])
})

test('a config that could not be decrypted is not used', async () => {
    const { service, vault, saved } = fixture()
    await service.load()
    vault.unlock = async () => { throw new Error('Vault unlock cancelled') }
    await assert.rejects(service.load(), /Vault unlock cancelled/)
    await service.save()
    assert.deepEqual(saved().config.profiles, [{ name: 'server' }])
})
