import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it, TestContext } from 'node:test'
import ts from 'typescript'

// The component itself needs Angular and webpack to load, so compile only its key handlers.
function loadKeyHandlers (): any {
    const file = new URL('../src/components/searchPanel.component.ts', import.meta.url)
    const ast = ts.createSourceFile('searchPanel.ts', readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const component = ast.statements.find((n): n is ts.ClassDeclaration => ts.isClassDeclaration(n) && n.name?.text === 'SearchPanelComponent')!
    const methods = component.members
        .filter(n => ['onKeyDown', 'onKeyUp', 'onBlur', 'stopRepeat'].includes(n.name?.getText(ast) ?? ''))
        .map(n => n.getText(ast))
    const code = ts.transpileModule(`class Probe { ${methods.join('\n')} }; return Probe`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText
    return new Function(code)()
}

const KeyHandlers = loadKeyHandlers()
const enter = { key: 'Enter', repeat: false }

function setup (t: TestContext): { panel: any, searches: () => number } {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
    let count = 0
    const panel = Object.assign(new KeyHandlers(), {
        HOLD_DELAY: 400,
        REPEAT_INTERVAL: 100,
        holdTimer: null,
        repeatTimer: null,
        state: { resultCount: 3 },
        ngZone: { run: (f: () => void) => f(), runOutsideAngular: (f: () => void) => f() },
        findPrevious: () => count++,
    })
    return { panel, searches: () => count }
}

describe('search panel Enter key', () => {
    for (const heldFor of [100, 399, 425, 499, 501]) {
        it(`searches exactly once when released after ${heldFor} ms`, t => {
            const { panel, searches } = setup(t)
            panel.onKeyDown(enter)
            t.mock.timers.tick(Math.min(heldFor, 400))
            t.mock.timers.tick(Math.max(heldFor - 400, 0))
            panel.onKeyUp(enter)
            t.mock.timers.tick(1000)
            assert.equal(searches(), 1)
        })
    }

    it('keeps repeating while held, without an extra search on release', t => {
        const { panel, searches } = setup(t)
        panel.onKeyDown(enter)
        t.mock.timers.tick(400)
        t.mock.timers.tick(100)
        t.mock.timers.tick(100)
        assert.equal(searches(), 2)
        panel.onKeyUp(enter)
        t.mock.timers.tick(1000)
        assert.equal(searches(), 2)
    })

    it('does not search when focus is lost before the first repeat', t => {
        const { panel, searches } = setup(t)
        panel.onKeyDown(enter)
        t.mock.timers.tick(400)
        t.mock.timers.tick(25)
        panel.onBlur()
        panel.onKeyUp(enter)
        t.mock.timers.tick(1000)
        assert.equal(searches(), 0)
    })
})
