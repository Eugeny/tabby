import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/components/appRoot.component.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('appRoot.component.ts', source, ts.ScriptTarget.Latest, true)
const component = ast.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'AppRootComponent')

function fixture ({ location = 'left', stored = null, available = 1000, rendered = 200, storageFails = false } = {}) {
    const storage = {
        value: stored,
        getItem () {
            if (storageFails) { throw new Error('Storage unavailable') }
            return this.value
        },
        setItem (key, value) {
            if (storageFails) { throw new Error('Storage unavailable') }
            assert.equal(key, 'sideTabWidth')
            this.value = value
        },
    }
    const names = new Set([
        'sideTabWidth', 'tabBarResize', 'loadSideTabWidth', 'hasVerticalTabs',
        'startTabBarResize', 'onTabBarResize', 'stopTabBarResize', 'ngDoCheck', 'ngOnDestroy',
    ])
    const members = component.members.filter(node => names.has(node.name?.getText(ast)))
    const code = ts.transpileModule(`class Probe { ${members.map(node => node.getText(ast)).join('\n')} }; return Probe`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, experimentalDecorators: true },
    }).outputText
    const Probe = new Function('window', 'HostListener', code)({ localStorage: storage }, () => () => {})
    const app = new Probe()
    app.config = { store: { appearance: { tabsLocation: location, tabsInFullscreen: false } } }
    app.hostWindow = { isFullscreen: false }
    let captured = null
    const handle = {
        isConnected: true,
        parentElement: { clientWidth: available },
        previousElementSibling: { getBoundingClientRect: () => ({ width: rendered }) },
        setPointerCapture (id) { captured = id },
        hasPointerCapture (id) { return captured === id },
        releasePointerCapture () { captured = null },
    }
    const event = (clientX, extra = {}) => ({
        clientX, pointerId: 7, button: 0, isPrimary: true,
        currentTarget: handle, preventDefault () {}, stopPropagation () {}, ...extra,
    })
    return { app, storage, handle, event, captured: () => captured }
}

test('resizes left and right tab bars in mirrored directions and remembers the width', () => {
    for (const [location, clientX] of [['left', 350], ['right', 50]]) {
        const f = fixture({ location })
        assert.equal(typeof f.app.startTabBarResize, 'function', 'AppRoot must implement sidebar resizing')
        f.app.startTabBarResize(f.event(200))
        f.app.onTabBarResize(f.event(clientX))
        assert.equal(f.app.sideTabWidth, 350)
        f.app.stopTabBarResize()
        assert.equal(f.storage.value, '350')
        assert.equal(f.captured(), null)
        assert.equal(fixture({ stored: f.storage.value, location }).app.sideTabWidth, 350)
    }
})

test('limits dragging and uses main-content space, not window width', () => {
    for (const [available, clientX, expected] of [
        [1000, -1000, 120],
        [1000, 2000, 600],
        [350, 2000, 230],
        [180, 2000, 120],
    ]) {
        const f = fixture({ available })
        f.app.startTabBarResize(f.event(200))
        f.app.onTabBarResize(f.event(clientX))
        assert.equal(f.app.sideTabWidth, expected)
    }
})

test('keeps the existing default for missing, invalid, or unavailable storage', () => {
    for (const stored of [null, '', 'bad', 'NaN', 'Infinity', '-1', '0', '119', '601']) {
        assert.equal(fixture({ stored }).app.sideTabWidth, null)
    }
    const f = fixture({ storageFails: true })
    assert.equal(f.app.sideTabWidth, null)
    f.app.startTabBarResize(f.event(200))
    f.app.onTabBarResize(f.event(250))
    assert.doesNotThrow(() => f.app.stopTabBarResize())
    assert.equal(f.app.sideTabWidth, 250)
})

test('starts from rendered width and ignores secondary buttons and unrelated pointers', () => {
    const f = fixture({ stored: '500', rendered: 250 })
    f.app.startTabBarResize(f.event(200, { button: 2 }))
    assert.equal(f.captured(), null)
    f.app.startTabBarResize(f.event(200))
    f.app.onTabBarResize(f.event(300, { pointerId: 9 }))
    assert.equal(f.app.sideTabWidth, 500)
    f.app.stopTabBarResize(f.event(300, { pointerId: 9 }))
    assert.equal(f.captured(), 7)
    f.app.onTabBarResize(f.event(250))
    assert.equal(f.app.sideTabWidth, 300)
})

test('cleanup after cancellation, lost capture, blur, or destruction stops further movement', () => {
    for (const end of [
        f => f.app.stopTabBarResize(f.event(250)),
        f => { f.handle.releasePointerCapture(); f.app.stopTabBarResize(f.event(250)) },
        f => f.app.stopTabBarResize(),
        f => f.app.ngOnDestroy(),
    ]) {
        const f = fixture()
        f.app.startTabBarResize(f.event(200))
        f.app.onTabBarResize(f.event(250))
        end(f)
        f.app.onTabBarResize(f.event(400))
        assert.equal(f.app.sideTabWidth, 250)
        assert.equal(f.captured(), null)
        assert.equal(f.app.tabBarResize, null)
    }
})

test('changing tab location or hiding the tab bar ends an active drag', () => {
    for (const change of [
        f => { f.app.config.store.appearance.tabsLocation = 'top' },
        f => { f.app.config.store.appearance.tabsLocation = 'right' },
        f => { f.app.hostWindow.isFullscreen = true },
        f => { f.handle.isConnected = false },
    ]) {
        const f = fixture()
        f.app.startTabBarResize(f.event(200))
        change(f)
        f.app.ngDoCheck()
        assert.equal(f.app.tabBarResize, null)
        assert.equal(f.captured(), null)
    }
    const f = fixture({ location: 'top' })
    f.app.startTabBarResize(f.event(200))
    assert.equal(f.captured(), null)
})
