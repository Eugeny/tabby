import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

// ponytail: copied from commandSelector.test.mjs. Move to a shared helper when a third test needs it
function loadMethod (file, className, name, bindings = {}) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const cls = ast.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === className)
    const method = cls.members.find(n => n.name?.getText(ast) === name)
    const code = ts.transpileModule(`class Probe { ${method.getText(ast)} }; return Probe`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText
    return new Function(...Object.keys(bindings), code)(...Object.values(bindings))
}

function getPassphrase (modalResult) {
    const Probe = loadMethod('../src/services/vault.service.ts', 'VaultService', 'getPassphrase', {
        _rememberedPassphrase: null,
        UnlockVaultModalComponent: class {},
        setTimeout: () => {},
    })
    const service = Object.assign(new Probe(), { ngbModal: { open: () => ({ result: modalResult }) } })
    return service.getPassphrase()
}

test('empty Enter, cancel and dismiss all reject as a cancelled unlock', async () => {
    for (const result of [
        () => Promise.resolve({ passphrase: undefined, rememberFor: 1 }),
        () => Promise.resolve({ passphrase: '', rememberFor: 1 }),
        () => Promise.resolve(null),
        () => Promise.reject(new Error('dismissed')),
    ]) {
        await assert.rejects(getPassphrase(result()), { message: 'Vault unlock cancelled' })
    }
})

test('a real passphrase is returned', async () => {
    assert.equal(await getPassphrase(Promise.resolve({ passphrase: 'pw', rememberFor: 1 })), 'pw')
})
