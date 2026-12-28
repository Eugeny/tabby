import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import ts from 'typescript'

function methodsOf (file: string, className: string, names: string[]): string {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const cls = ast.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === className) as ts.ClassDeclaration
    return cls.members.filter(n => names.includes(n.name?.getText(ast) ?? '')).map(n => n.getText(ast)).join('\n')
}

/** Builds a tab from the real methods of the component, which cannot be imported without Angular */
function makeTab (file: string, className: string, props: any): any {
    const code = ts.transpileModule(`
        class Base { ${methodsOf('../src/api/baseTerminalTab.component.ts', 'BaseTerminalTabComponent', ['getStateForRecovery'])} }
        class Tab extends Base { ${methodsOf(file, className, ['getRecoveryToken'])} }
        return Tab
    `, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText
    return Object.assign(new (new Function(code)())(), props)
}

const session = { getID: () => 'new-pty', getWorkingDirectory: async () => '/new' }

for (const [name, file, className] of [
    ['local', '../../tabby-local/src/components/terminalTab.component.ts', 'TerminalTabComponent'],
    ['connectable', '../src/api/connectableTerminalTab.component.ts', 'ConnectableTerminalTabComponent'],
]) {
    describe(`Recovery token of a ${name} tab`, () => {
        const profile = { type: name, options: { cwd: '/old', restoreFromPTYID: 'old-pty' } }

        it('keeps the restored contents until the tab is shown', async () => {
            const tab = makeTab(file, className, {
                profile,
                session: null,
                savedState: 'history',
                frontendIsReady: false,
                frontend: { saveState: () => '' },
            })
            const token = await tab.getRecoveryToken({ includeState: true })
            assert.equal(token.savedState, 'history')
            assert.equal(token.profile.options.restoreFromPTYID, 'old-pty')
            assert.equal(token.profile.options.cwd, '/old')
        })

        it('uses the current contents once the tab has been shown', async () => {
            const tab = makeTab(file, className, {
                profile,
                session,
                savedState: 'history',
                frontendIsReady: true,
                frontend: { saveState: () => 'history and more' },
            })
            const token = await tab.getRecoveryToken({ includeState: true })
            assert.equal(token.savedState, 'history and more')
        })

        it('does not include the contents unless asked to', async () => {
            const tab = makeTab(file, className, {
                profile,
                session: null,
                savedState: 'history',
                frontendIsReady: false,
                frontend: { saveState: () => '' },
            })
            assert.ok(!(await tab.getRecoveryToken({ includeState: false })).savedState)
            assert.ok(!(await tab.getRecoveryToken()).savedState)
        })
    })
}

it('Recovery token of a local tab points to the current PTY once the tab has been shown', async () => {
    const tab = makeTab('../../tabby-local/src/components/terminalTab.component.ts', 'TerminalTabComponent', {
        profile: { options: { cwd: '/old', restoreFromPTYID: 'old-pty' } },
        session,
        frontendIsReady: true,
        frontend: { saveState: () => '' },
    })
    const { options } = (await tab.getRecoveryToken({ includeState: true })).profile
    assert.equal(options.restoreFromPTYID, 'new-pty')
    assert.equal(options.cwd, '/new')
})
