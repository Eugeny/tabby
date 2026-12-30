import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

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
const Probe = loadMethod('../src/profiles.ts', 'LocalProfilesService', 'optionsFromShell')

function optionsFor (env) {
    const provider = new Probe()
    provider.configDefaults = { options: { env: { __nonStructural: true } } }
    return provider.optionsFromShell({ command: 'shell', env })
}

test('an empty shell environment leaves env unset for profile defaults', () => {
    assert.equal(optionsFor({}).env, undefined)
})

test('a shell with explicit environment variables keeps its overrides', () => {
    const env = { EXAMPLE: 'value', EMPTY: '' }
    assert.deepEqual(optionsFor(env).env, env)
})
