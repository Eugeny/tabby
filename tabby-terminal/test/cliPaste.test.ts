import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

class BaseTerminalTabComponent {
    sent: string[] = []
    constructor (public session: object|null = {}) { }
    sendInput (text: string) { this.sent.push(text) }
}

class SplitTabComponent {
    constructor (private focusedTab: object|null) { }
    getFocusedTab () { return this.focusedTab }
}

// cli.ts pulls in Angular and the terminal component, so only the method under test is compiled
function loadHandlePaste (): (text: string) => void {
    const source = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8')
    const ast = ts.createSourceFile('cli.ts', source, ts.ScriptTarget.Latest, true)
    const cls = ast.statements.find(ts.isClassDeclaration)!
    const method = cls.members.find(x => x.name?.getText(ast) === 'handlePaste')!
    const code = ts.transpileModule(`class Probe { ${method.getText(ast)} }; return Probe.prototype.handlePaste`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText
    return new Function('BaseTerminalTabComponent', 'SplitTabComponent', code)(BaseTerminalTabComponent, SplitTabComponent)
}

function paste (activeTab: object|null): number {
    let raised = 0
    loadHandlePaste().call({ app: { activeTab }, hostWindow: { bringToFront: () => raised++ } }, 'C:\\a b.txt')
    return raised
}

test('pastes into the focused pane of a split tab', () => {
    const pane = new BaseTerminalTabComponent()
    assert.equal(paste(new SplitTabComponent(pane)), 1)
    assert.deepEqual(pane.sent, ['C:\\a b.txt'])
})

test('pastes into a terminal tab that is not wrapped in a split tab', () => {
    const tab = new BaseTerminalTabComponent()
    assert.equal(paste(tab), 1)
    assert.deepEqual(tab.sent, ['C:\\a b.txt'])
})

test('does nothing without a focused terminal that has a session', () => {
    const closed = new BaseTerminalTabComponent(null)
    for (const tab of [null, {}, closed, new SplitTabComponent(null), new SplitTabComponent({}), new SplitTabComponent(closed)]) {
        assert.equal(paste(tab), 0)
    }
    assert.deepEqual(closed.sent, [])
})
