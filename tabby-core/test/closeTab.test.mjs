import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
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

class Tab {
    constructor (displayTitle, props = {}) {
        Object.assign(this, { displayTitle, answer: true, effectivelyPinned: false, askedToClose: 0, destroyed: false }, props)
    }

    async canClose () {
        this.askedToClose++
        return this.answer
    }

    destroy () {
        this.destroyed = true
    }
}

class SplitTab extends Tab {
    getAllTabs () {
        return this.panes
    }
}

const AppService = loadMethods('../src/services/app.service.ts', 'AppService', [
    'closeTab', 'closeTabs', 'closePane', 'canCloseTab', 'askToClose', 'getParentTab',
], { SplitTabComponent: SplitTab })

const CLOSE = 0
const CANCEL = 1

function fixture ({ confirmTabClose, respond = () => CLOSE, tabs }) {
    const dialogs = []
    const app = Object.assign(new AppService(), {
        tabs,
        closingTabs: new Set(),
        closedTabsStack: [],
        config: { store: { appearance: { confirmTabClose } } },
        tabRecovery: { getFullRecoveryToken: async tab => ({ tab }) },
        translate: { instant: (key, params = {}) => key.replace(/{(\w+)}/g, (_, name) => params[name]) },
        platform: {
            showMessageBox: async options => {
                dialogs.push(options)
                return { response: await respond() }
            },
        },
    })
    return { app, dialogs, messages: () => dialogs.map(x => x.message), open: () => tabs.filter(x => !x.destroyed).map(x => x.displayTitle) }
}

const settled = () => new Promise(resolve => setTimeout(resolve))

test('closing a tab does not ask unless the option is on', async () => {
    const f = fixture({ confirmTabClose: false, tabs: [new Tab('a'), new Tab('b'), new Tab('c')] })
    await f.app.closeTab(f.app.tabs[0], true)
    await f.app.closeTabs(f.app.tabs.slice(1))
    await settled()
    assert.deepEqual(f.messages(), [])
    assert.deepEqual(f.open(), [])
})

test('asks about the tab by name, and Cancel keeps it open', async () => {
    let response = CANCEL
    const f = fixture({ confirmTabClose: true, respond: () => response, tabs: [new Tab('htop')] })
    await f.app.closeTab(f.app.tabs[0], true)
    assert.deepEqual(f.messages(), ['Close "htop"?'])
    assert.deepEqual(f.dialogs[0].buttons, ['Close', 'Cancel'])
    assert.equal(f.dialogs[0].cancelId, CANCEL)
    assert.deepEqual(f.open(), ['htop'])

    response = CLOSE
    await f.app.closeTab(f.app.tabs[0], true)
    assert.equal(f.dialogs.length, 2)
    assert.deepEqual(f.open(), [])
})

test('a tab that has asked on its own, or refuses to close, is not asked about again', async () => {
    const f = fixture({ confirmTabClose: true, tabs: [new Tab('vim', { answer: 'confirmed' }), new Tab('busy', { answer: false })] })
    await f.app.closeTab(f.app.tabs[0], true)
    await f.app.closeTab(f.app.tabs[1], true)
    assert.deepEqual(f.messages(), [])
    assert.deepEqual(f.open(), ['busy'])
})

test('internal closes such as restarting a tab do not ask', async () => {
    const f = fixture({ confirmTabClose: true, tabs: [new Tab('a')] })
    await f.app.closeTab(f.app.tabs[0], false, true)
    assert.deepEqual(f.messages(), [])
    assert.deepEqual(f.open(), [])
})

test('closing a tab again while it is closing does not ask again', async () => {
    let answer, saved
    const f = fixture({ confirmTabClose: true, respond: () => new Promise(resolve => { answer = resolve }), tabs: [new Tab('a')] })
    f.app.tabRecovery.getFullRecoveryToken = () => new Promise(resolve => { saved = () => resolve({}) })
    const close = async () => { f.app.closeTab(f.app.tabs[0], true); await settled() }

    await close()
    await close()
    assert.equal(f.dialogs.length, 1)
    answer(CANCEL)
    await settled()

    await close()
    assert.equal(f.dialogs.length, 2)
    answer(CLOSE)
    await settled()
    await close()
    assert.equal(f.dialogs.length, 2)
    saved()
    await settled()
    assert.deepEqual(f.open(), [])
    assert.equal(f.app.closedTabsStack.length, 1)
    assert.equal(f.app.closingTabs.size, 0)
})

test('a tab that goes away while the question is open is not kept for reopening', async () => {
    let answer
    const f = fixture({ confirmTabClose: true, respond: () => new Promise(resolve => { answer = resolve }), tabs: [new Tab('a')] })
    const closing = f.app.closeTab(f.app.tabs[0], true)
    await settled()
    f.app.tabs = []
    answer(CLOSE)
    await closing
    assert.deepEqual(f.app.closedTabsStack, [])
})

test('with the option off, a repeated close reaches the tab each time, as before', async () => {
    const f = fixture({ confirmTabClose: false, tabs: [new Tab('busy', { answer: false })] })
    await Promise.all([f.app.closeTab(f.app.tabs[0], true), f.app.closeTab(f.app.tabs[0], true)])
    assert.equal(f.app.tabs[0].askedToClose, 2)
})

test('closing several tabs asks once, counts only the tabs that will close, and lets each object', async () => {
    const tabs = [new Tab('a'), new Tab('pinned', { effectivelyPinned: true }), new Tab('b'), new Tab('busy', { answer: false })]
    const f = fixture({ confirmTabClose: true, tabs })
    await f.app.closeTabs(tabs)
    await settled()
    assert.deepEqual(f.messages(), ['Close 3 tabs?'])
    assert.deepEqual(f.open(), ['pinned', 'busy'])
})

test('cancelling closes none of several tabs, and one tab is asked about by name', async () => {
    const f = fixture({ confirmTabClose: true, respond: () => CANCEL, tabs: [new Tab('a'), new Tab('b')] })
    await f.app.closeTabs(f.app.tabs)
    await f.app.closeTabs(f.app.tabs.slice(1))
    await f.app.closeTabs([])
    await settled()
    assert.deepEqual(f.messages(), ['Close 2 tabs?', 'Close "b"?'])
    assert.deepEqual(f.open(), ['a', 'b'])
})

test('closing a pane asks only when that closes the tab', async () => {
    const panes = [new Tab('left'), new Tab('right'), new Tab('only')]
    const tabs = [new SplitTab('split', { panes: panes.slice(0, 2) }), new SplitTab('single', { panes: panes.slice(2) }), new Tab('settings')]

    const on = fixture({ confirmTabClose: true, respond: () => CANCEL, tabs })
    await on.app.closePane(panes[0])
    await on.app.closePane(panes[2])
    await on.app.closePane(tabs[2])
    assert.deepEqual(on.messages(), ['Close "single"?', 'Close "settings"?'])
    assert.deepEqual(panes.map(x => x.destroyed), [true, false, false])

    const off = fixture({ confirmTabClose: false, tabs })
    await off.app.closePane(panes[2])
    assert.deepEqual(off.messages(), [])
    assert.equal(panes[2].destroyed, true)
    assert.equal(panes[2].askedToClose, 0)
})

test('a split tab counts as confirmed once any of its panes has asked', async () => {
    const Split = loadMethods('../src/components/splitTab.component.ts', 'SplitTabComponent', ['canClose'])
    const canClose = answers => Object.assign(new Split(), { getAllTabs: () => answers.map(answer => new Tab('', { answer })) }).canClose()
    assert.equal(await canClose([]), true)
    assert.equal(await canClose([true, true]), true)
    assert.equal(await canClose([true, 'confirmed']), 'confirmed')
    assert.equal(await canClose(['confirmed', false]), false)
})

const Header = loadMethods('../src/components/tabHeader.component.ts', 'TabHeaderComponent', [
    'areButtonsHidden', 'onOptionsButtonClick', 'onCloseButtonClick', 'isButtonClickIgnored', 'onDoubleClick', 'onMouseDown', 'isOnCloseButton',
], { HostListener: () => () => undefined, pressedCloseButton: null })

const CLICK_X = { title: 60, options: 157, close: 183 }

function tabBar (terminal, names) {
    const bar = { closed: [], renamed: [], menus: [], animating: false, headers: {} }
    for (const name of names) {
        bar.headers[name] = Object.assign(new Header(), {
            tab: name, active: false, config: { store: { terminal } },
            closeButton: { nativeElement: { getBoundingClientRect: () => ({ left: 170, right: 196, top: 6, bottom: 32 }) } },
            onContextMenu: () => bar.menus.push(name),
            app: {
                renameTab: tab => bar.renamed.push(tab),
                closeTab: (tab, checkCanClose) => { assert.equal(checkCanClose, true); bar.closed.push(tab) },
            },
        })
    }
    bar.select = name => Object.values(bar.headers).forEach(x => { x.active = x.tab === name })
    /** One click of a click sequence, on the place of one of the buttons or on the title */
    bar.click = (name, detail, where = 'close') => {
        const h = bar.headers[name]
        const event = { detail, which: 1, clientX: CLICK_X[where], clientY: 19, stopPropagation: () => undefined }
        h.onMouseDown(event)
        // A hidden button gets no clicks, unless the theme is still animating it
        if (where !== 'title' && (!h.areButtonsHidden || bar.animating)) {
            where === 'close' ? h.onCloseButtonClick(event) : h.onOptionsButtonClick(event)
        }
        bar.select(name)
        if (detail === 2) {
            h.onDoubleClick(event)
        }
    }
    return bar
}

const HIDE = { hideCloseButtonOnInactiveTabs: true, doubleClickClosesInactiveTabs: false }
const HIDE_AND_DOUBLE_CLICK = { hideCloseButtonOnInactiveTabs: true, doubleClickClosesInactiveTabs: true }

test('the buttons are hidden on inactive tabs only, and only if that is turned on', () => {
    const hidden = (terminal, active) => Object.assign(tabBar(terminal, ['a']).headers.a, { active }).areButtonsHidden
    assert.deepEqual([hidden({}, false), hidden({}, true), hidden(HIDE, false), hidden(HIDE, true)], [undefined, false, true, false])
})

test('a hidden button that still gets clicks only selects the tab', () => {
    for (const where of ['close', 'options']) {
        const bar = tabBar(HIDE, ['a', 'b'])
        bar.animating = true
        bar.select('b')
        bar.click('a', 1, where)
        assert.equal(bar.headers.a.active, true)
        assert.deepEqual([bar.closed, bar.menus], [[], []])
    }
})

test('a double click where the options button is hidden renames the tab and does not open its menu', () => {
    for (const terminal of [HIDE, HIDE_AND_DOUBLE_CLICK]) {
        const bar = tabBar(terminal, ['a', 'b'])
        bar.select('b')
        bar.click('a', 1, 'options')
        bar.click('a', 2, 'options')
        assert.deepEqual([bar.menus, bar.closed, bar.renamed], [[], [], ['a']])

        // A separate click presses the button, now that it can be seen
        bar.click('a', 1, 'options')
        assert.deepEqual(bar.menus, ['a'])
    }
})

test('a double click where the close button is hidden renames the tab', () => {
    const bar = tabBar(HIDE, ['a', 'b'])
    bar.select('b')
    bar.click('a', 1)
    bar.click('a', 2)
    assert.equal(bar.headers.a.active, true)
    assert.deepEqual([bar.closed, bar.renamed], [[], ['a']])

    // A separate click presses the button, now that it can be seen
    bar.click('a', 1)
    assert.deepEqual(bar.closed, ['a'])
})

test('or closes it, if that is turned on', () => {
    for (const animating of [false, true]) {
        const bar = Object.assign(tabBar(HIDE_AND_DOUBLE_CLICK, ['a', 'b']), { animating })
        bar.select('b')
        bar.click('a', 1)
        assert.deepEqual(bar.closed, [])
        bar.click('a', 2)
        assert.deepEqual([bar.closed, bar.renamed], [['a'], []])
    }
})

test('a double click on a visible close button closes one tab, not the next one that moves into its place', () => {
    // The second click lands on the next tab: on its title while it is still moving, or on one of its buttons
    for (const where of ['title', 'options', 'close']) {
        for (const [terminal, renamed] of [[HIDE, ['b']], [HIDE_AND_DOUBLE_CLICK, []]]) {
            const bar = tabBar(terminal, ['a', 'b'])
            bar.click('b', 1)
            bar.click('a', 1, 'title')
            bar.click('a', 1)
            assert.deepEqual(bar.closed, ['a'])
            bar.select('b')
            bar.click('b', 2, where)
            assert.deepEqual([bar.closed, bar.renamed, bar.menus], [['a'], renamed, []])
        }
    }
})

test('a double click on the title always renames', () => {
    for (const terminal of [{}, HIDE, HIDE_AND_DOUBLE_CLICK]) {
        const bar = tabBar(terminal, ['a', 'b'])
        bar.select('b')
        for (const name of ['a', 'b', 'b']) {
            bar.click(name, 1, 'title')
            bar.click(name, 2, 'title')
        }
        assert.deepEqual([bar.closed, bar.renamed], [[], ['a', 'b', 'b']])
    }
})

test('clicks and double clicks work as before while the buttons are not hidden', () => {
    for (const doubleClickClosesInactiveTabs of [false, true]) {
        const bar = tabBar({ hideCloseButtonOnInactiveTabs: false, doubleClickClosesInactiveTabs }, ['a', 'b'])
        bar.select('b')
        bar.click('a', 1)
        bar.click('a', 2)
        assert.deepEqual([bar.closed, bar.renamed, bar.menus], [['a', 'a'], ['a'], []])
        bar.click('b', 1, 'options')
        bar.click('b', 2, 'options')
        assert.deepEqual([bar.closed, bar.renamed, bar.menus], [['a', 'a'], ['a', 'b'], ['b', 'b']])
    }
})
