import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import { Subject } from 'rxjs'
import ts from 'typescript'

// Compile the actual methods without bootstrapping Angular and Electron
function loadMethods (file: string, className: string, names: string[], bindings: Record<string, unknown>): any {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const cls = ast.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === className) as ts.ClassDeclaration
    const methods = names.map(name => cls.members.find(n => n.name?.getText(ast) === name)!.getText(ast)).join('\n')
    const code = ts.transpileModule(`class Probe { ${methods} }; return Probe`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    return new Function(...Object.keys(bindings), code)(...Object.values(bindings))
}

const SplitTabMethods = loadMethods('../../tabby-core/src/components/splitTab.component.ts', 'SplitTabComponent', ['_isFocusedPane', 'focus'], {})
class SplitTab extends SplitTabMethods {
    _alsoFocusedTabs: any[] = []
    panes: any[] = []
    focusedTab: any = null
    maximizedTab: any = null
    focusChanged = new Subject<unknown>()
    layout = (): void => undefined
    getAllTabs () { return this.panes }
    getFocusedTab () { return this.focusedTab }
}

// The pane class is only known after loading it, so its instanceof checks are resolved late
let Pane: any = null
const PaneBindings = { SplitTabComponent: SplitTab, BaseTerminalTabComponent: { [Symbol.hasInstance]: (x: unknown) => x instanceof Pane } }
Pane = loadMethods('../src/api/baseTerminalTab.component.ts', 'BaseTerminalTabComponent', ['forEachFocusedTerminalPane', 'handleRightMouseUp', 'paste'], {
    ...PaneBindings,
    normalizePasteLineEndings: (data: string) => data,
})
const Broadcast = loadMethods('../src/services/multifocus.service.ts', 'MultifocusService', [
    'inputSubscription', 'currentSplitTab', 'broadcastGroup', 'start', 'cancel', 'focusAllTabs', 'focusAllPanes', 'toggleInBroadcastGroup', 'isInBroadcastGroup',
], {
    ...PaneBindings,
    document: { querySelector: () => ({ style: {} }) },
})

function fixture () {
    const split = new SplitTab()
    const clipboard = { text: 'P', dialogs: 0, onDialog: (): void => undefined }
    const platform = {
        readClipboard: () => clipboard.text,
        showMessageBox: async () => { clipboard.dialogs++; clipboard.onDialog(); return { response: 0 } },
    }
    const broadcast = Object.assign(new Broadcast(), { app: { activeTab: split, tabs: [split] }, warningElement: { style: { display: 'none' } } })
    const panes = Array.from({ length: 4 }, () => {
        const sent: string[] = []
        const input$ = new Subject<string>()
        const pane = Object.assign(new Pane(), {
            parent: split,
            frontend: { input$, focus: () => undefined, supportsBracketedPaste: () => false },
            destroyed$: new Subject<void>(),
            sendInput: (data: string) => sent.push(data),
            // A pane's blurred$ cancels the broadcast, see BaseTerminalTabComponent.ngOnInit()
            emitBlurred: () => broadcast.cancel(),
            emitFocused: () => undefined,
            config: { store: { terminal: { rightClick: 'paste', warnOnMultilinePaste: true } } },
            rightMouseDownTime: Date.now(),
            platform,
            translate: { instant: (text: string) => text },
            alternateScreenActive: false,
        })
        return { pane, sent, input$ }
    })
    split.panes = panes.map(x => x.pane)
    split.focusedTab = split.panes[0]
    const mark = (...indexes: number[]) => indexes.forEach(i => broadcast.toggleInBroadcastGroup(panes[i].pane))
    // Typing goes to the source pane's own session; the others receive it through the broadcast
    const type = (i: number, data: string) => panes[i].input$.next(data)
    const sent = () => panes.map(x => x.sent)
    return { split, broadcast, panes, mark, type, sent, clipboard }
}

describe('pane broadcast group', () => {
    it('broadcasts only to the marked panes when two or more are marked', () => {
        const f = fixture()
        f.mark(0, 2)
        f.broadcast.focusAllPanes()
        f.type(0, 'ls')
        assert.deepEqual(f.sent(), [[], [], ['ls'], []])
        assert.deepEqual(f.split._alsoFocusedTabs, [f.panes[0].pane, f.panes[2].pane])
        f.broadcast.cancel()
        assert.deepEqual(f.split._alsoFocusedTabs, [])
    })

    it('hotkeys reach every receiving pane', () => {
        const f = fixture()
        f.mark(0, 2)
        f.broadcast.focusAllPanes()
        const reached: unknown[] = []
        f.panes[0].pane.forEachFocusedTerminalPane(t => reached.push(t))
        assert.deepEqual(reached, [f.panes[0].pane, f.panes[2].pane])
    })

    it('without a broadcast only the pane itself is handled', () => {
        const f = fixture()
        const reached: unknown[] = []
        f.panes[0].pane.forEachFocusedTerminalPane(t => reached.push(t))
        f.panes[1].pane.forEachFocusedTerminalPane(t => reached.push(t))
        assert.deepEqual(reached, [f.panes[0].pane, f.panes[1].pane])
    })

    it('destroying the source pane ends the broadcast so another can start', () => {
        const f = fixture()
        f.mark(0, 1)
        f.broadcast.focusAllPanes()
        // A replaced or last pane goes away without blurring any other pane
        f.panes[0].pane.destroyed$.next()
        assert.deepEqual(f.split._alsoFocusedTabs, [])
        f.mark(2, 3)
        f.split.focusedTab = f.panes[2].pane
        f.broadcast.focusAllPanes()
        f.type(2, 'x')
        assert.deepEqual(f.sent(), [[], [], [], ['x']])
    })

    it('closing the source pane clears the focused panes', () => {
        const f = fixture()
        f.mark(0, 2, 3)
        f.broadcast.focusAllPanes()
        // SplitTabComponent.removeTab() detaches the pane before the others report blur
        f.panes[0].pane.parent = null
        f.broadcast.cancel()
        assert.deepEqual(f.split._alsoFocusedTabs, [])
        const reached: unknown[] = []
        f.panes[2].pane.forEachFocusedTerminalPane(t => reached.push(t))
        assert.deepEqual(reached, [f.panes[2].pane])
    })

    it('starting from an unmarked pane moves focus into the group', () => {
        const f = fixture()
        f.split.focusedTab = f.panes[1].pane
        f.mark(2, 3)
        f.broadcast.focusAllPanes()
        assert.equal(f.split.getFocusedTab(), f.panes[2].pane)
        f.type(2, 'x')
        assert.deepEqual(f.sent(), [[], [], [], ['x']])
    })

    it('with fewer than two marked panes every pane receives input', () => {
        const f = fixture()
        f.mark(1)
        f.broadcast.focusAllPanes()
        f.type(0, 'x')
        assert.deepEqual(f.sent(), [[], ['x'], ['x'], ['x']])
        assert.deepEqual(f.split._alsoFocusedTabs, f.split.panes)
        assert.equal(f.broadcast.isInBroadcastGroup(f.panes[1].pane), false)
    })

    it('starting again during a broadcast keeps its targets', () => {
        const f = fixture()
        f.mark(0, 1)
        f.broadcast.focusAllPanes()
        f.mark(2, 3)
        f.broadcast.focusAllPanes()
        f.type(0, 'x')
        assert.deepEqual(f.sent(), [[], ['x'], [], []])
    })

    it('an all-tabs broadcast during a pane broadcast changes nothing', () => {
        const f = fixture()
        f.mark(0, 1)
        f.broadcast.focusAllPanes()
        f.broadcast.focusAllTabs()
        assert.equal(f.broadcast.warningElement.style.display, 'none')
        f.type(0, 'x')
        assert.deepEqual(f.sent(), [[], ['x'], [], []])
    })

    it('a source pane without a terminal yet leaves nothing behind', () => {
        const f = fixture()
        const frontend = f.panes[0].pane.frontend
        f.panes[0].pane.frontend = undefined
        f.broadcast.focusAllPanes()
        assert.deepEqual(f.split._alsoFocusedTabs, [])
        f.panes[0].pane.frontend = frontend
        f.broadcast.focusAllPanes()
        f.type(0, 'x')
        assert.deepEqual(f.sent(), [[], ['x'], ['x'], ['x']])
    })

    it('right-click paste in a receiving pane ends the broadcast and pastes there', async () => {
        const f = fixture()
        f.mark(0, 2)
        f.broadcast.focusAllPanes()
        const event = { preventDefault: () => undefined, stopPropagation: () => undefined }
        await f.panes[2].pane.handleRightMouseUp(event)
        assert.equal(f.split.getFocusedTab(), f.panes[2].pane)
        assert.deepEqual(f.split._alsoFocusedTabs, [])
        assert.deepEqual(f.sent(), [[], [], ['P'], []])
        f.type(0, 'x')
        assert.deepEqual(f.sent(), [[], [], ['P'], []])
    })

    it('right-click paste in the source pane pastes into every receiving pane', async () => {
        const f = fixture()
        f.mark(0, 2)
        f.broadcast.focusAllPanes()
        const event = { preventDefault: () => undefined, stopPropagation: () => undefined }
        await f.panes[0].pane.handleRightMouseUp(event)
        assert.deepEqual(f.sent(), [['P'], [], ['P'], []])
        assert.deepEqual(f.split._alsoFocusedTabs, [f.panes[0].pane, f.panes[2].pane])
    })

    it('a multi-line paste during a broadcast is confirmed once', async () => {
        const f = fixture()
        f.mark(0, 2)
        f.broadcast.focusAllPanes()
        f.clipboard.text = 'a\rb'
        await f.panes[0].pane.paste()
        assert.equal(f.clipboard.dialogs, 1)
        assert.deepEqual(f.sent(), [['a\rb'], [], ['a\rb'], []])
    })

    it('a paste goes to the panes picked when it started', async () => {
        const f = fixture()
        f.mark(0, 2)
        f.broadcast.focusAllPanes()
        f.clipboard.text = 'a\rb'
        // Clicking to answer the confirmation can end the broadcast first
        f.clipboard.onDialog = () => f.broadcast.cancel()
        await f.panes[0].pane.paste()
        assert.deepEqual(f.sent(), [['a\rb'], [], ['a\rb'], []])
    })

    it('toggling a mark twice removes it', () => {
        const f = fixture()
        f.mark(0)
        assert.equal(f.broadcast.isInBroadcastGroup(f.panes[0].pane), true)
        f.mark(0)
        assert.equal(f.broadcast.isInBroadcastGroup(f.panes[0].pane), false)
    })

    it('marks are used for one broadcast only', () => {
        const f = fixture()
        f.mark(0, 1)
        f.broadcast.focusAllPanes()
        assert.equal(f.broadcast.isInBroadcastGroup(f.panes[0].pane), false)
        f.broadcast.cancel()
        f.broadcast.focusAllPanes()
        f.type(0, 'x')
        assert.deepEqual(f.sent(), [[], ['x'], ['x'], ['x']])
    })
})
