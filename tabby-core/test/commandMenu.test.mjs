import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'
import { firstBy } from 'thenby'
import slugify from 'slugify'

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

const Command = {}
Command.legacyID = loadMethod('../src/api/commands.ts', 'Command', 'legacyID', { slugify }).legacyID
Command.fromMenuItem = loadMethod('../src/api/commands.ts', 'Command', 'fromMenuItem', {
    slugify, Command, CommandLocation: { TabBodyMenu: 'body', TabHeaderMenu: 'header' },
}).fromMenuItem
function loadDeclarations (file, names, bindings = {}) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const declarations = ast.statements.filter(n => names.includes(n.name?.text)
        || (ts.isVariableStatement(n) && n.declarationList.declarations.some(d => names.includes(d.name.getText(ast)))))
    const code = ts.transpileModule(declarations.map(n => n.getText(ast).replace(/^export /, '')).join('\n'), {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText
    return new Function(...Object.keys(bindings), `${code}; return { ${names.join(', ')} }`)(...Object.values(bindings))
}

const { getContextMenuItemID } = loadDeclarations('../src/api/contextMenuItemProvider.ts', ['CONTEXT_MENU_ITEM_IDS', 'getContextMenuItemID'])
const { applyContextMenuOrder, filterContextMenuItems } = loadDeclarations('../src/utils.ts', ['CONTEXT_MENU_DIVIDER', 'applyContextMenuOrder', 'filterContextMenuItems'])
const CommandLocation = { TabBodyMenu: 'body', TabHeaderMenu: 'header', SFTPItemMenu: 'sftp' }
const MenuService = loadMethod('../src/services/commands.service.ts', 'CommandService', 'buildContextMenu', {
    firstBy, getContextMenuItemID, applyContextMenuOrder, filterContextMenuItems, CommandLocation,
})
class Service extends MenuService {
    config = { store: {} }
}

test('legacy menu items keep checkbox-ness and disabled state through commands', async () => {
    const commands = [
        { label: 'Plain', click: () => {} },
        { label: 'Unticked', type: 'checkbox', click: () => {} },
        { label: 'Ticked', type: 'radio', checked: true, click: () => {} },
        { label: 'Greyed', enabled: false, click: () => {} },
    ].flatMap(Command.fromMenuItem)
    assert.equal(commands[3].run, undefined)

    const service = Object.assign(new Service(), { getCommands: async () => commands })
    const menu = await service.buildContextMenu([{}], 'body')
    assert.deepEqual(menu.map(x => [x.label, x.type, x.checked, x.enabled]), [
        ['Plain', undefined, undefined, true],
        ['Unticked', 'checkbox', false, true],
        ['Ticked', 'checkbox', true, true],
        ['Greyed', undefined, undefined, false],
    ])
})

test('each context adds its own sections in order, and the first context keeps a shared command', async () => {
    const ran = []
    const command = (id, group, owner) => ({ id, label: id, group, locations: ['header'], run: () => ran.push(`${id}@${owner}`) })
    const byContext = new Map([
        // Already sorted by weight, as getCommands() returns them
        ['tab', [command('rename', 'common', 'tab'), command('new', 'new', 'tab'), command('color', 'common', 'tab'), command('close', 'close', 'tab')]],
        ['pane', [command('save', 'save', 'pane'), command('new', 'new', 'pane'), command('close', 'close', 'pane'), command('split', 'close', 'pane')]],
    ])
    const service = Object.assign(new Service(), { getCommands: async context => byContext.get(context.tab) })
    const menu = await service.buildContextMenu([{ tab: 'tab' }, { tab: 'pane' }], 'header')

    assert.deepEqual(menu.map(x => x.type === 'separator' ? '|' : x.label), [
        'rename', 'color', '|', 'new', '|', 'close', '|', 'save', '|', 'split',
    ])
    menu.find(x => x.label === 'close').click()
    assert.deepEqual(ran, ['close@tab'])
})

test('commands without an ID or locations do not break or swallow each other', async () => {
    const commands = [
        { label: 'One', locations: ['body'], run: () => {} },
        { label: 'Two', locations: ['body'], run: () => {} },
        { label: 'Elsewhere', locations: [], run: () => {} },
    ]
    const service = Object.assign(new Service(), { getCommands: async () => commands })
    const menu = await service.buildContextMenu([{}, {}], 'body')
    assert.deepEqual(menu.filter(x => x.type !== 'separator').map(x => x.label), ['One', 'Two', 'One', 'Two'])
})

test('legacy items with non-Latin labels get distinct IDs', () => {
    const ids = [{ label: '复制' }, { label: '粘贴' }, { label: 'Copy' }].flatMap(Command.fromMenuItem).map(x => x.id)
    assert.equal(new Set(ids).size, 3)
    assert.equal(ids[2], 'legacy:copy')
})

test('saved editor IDs filter and order command menus independently per location', async () => {
    const commands = [
        { id: 'terminal:copy', label: 'Copy', group: 'clipboard', locations: ['header', 'body'], run: async () => {} },
        { id: 'terminal:paste', label: 'Paste', group: 'clipboard', locations: ['header', 'body'], run: async () => {} },
        { id: 'core:split', label: 'Split', group: 'split', locations: ['header', 'body'] },
        { id: 'core:split-r', parent: 'core:split', label: 'Right', locations: ['header', 'body'], run: async () => {} },
        { id: 'custom:extra', label: 'Extra', group: 'custom', locations: ['header', 'body'], run: async () => {} },
    ]
    const contexts = []
    const service = Object.assign(new Service(), {
        getCommands: async context => {
            contexts.push(context)
            return commands
        },
        config: { store: { contextMenu: {
            disabledTabItems: ['copy'],
            disabledPaneItems: ['paste'],
            tabItemsOrder: ['split', '---', 'paste'],
            paneItemsOrder: ['copy', 'split'],
        } } },
    })
    const header = await service.buildContextMenu([{}], 'header')
    assert.deepEqual(header.map(x => x.type === 'separator' ? '|' : x.id), ['split', '|', 'paste', '|', 'custom:extra'])
    assert.equal(header[0].submenu[0].label, 'Right')
    const body = await service.buildContextMenu([{}], 'body')
    assert.deepEqual(body.map(x => x.type === 'separator' ? '|' : x.id), ['copy', 'split', '|', 'custom:extra'])
    assert.ok(contexts.every(x => x.contextMenu))
})

test('disabling a command section leaves no empty or consecutive separators', async () => {
    const service = Object.assign(new Service(), {
        config: { store: { contextMenu: { disabledTabItems: ['copy', 'paste', 'split'] } } },
        getCommands: async () => [
            { id: 'terminal:copy', label: 'Copy', group: 'copy', locations: ['header'] },
            { id: 'terminal:paste', label: 'Paste', group: 'paste', locations: ['header'] },
            { id: 'custom:extra', label: 'Extra', group: 'custom', locations: ['header'] },
            { id: 'core:split', label: 'Split', group: 'split', locations: ['header'] },
            { id: 'terminal:paste', label: 'Paste', group: 'trailing', locations: ['header'] },
        ],
    })
    const menu = await service.buildContextMenu([{}], 'header')
    assert.deepEqual(menu.map(x => x.id), ['custom:extra'])
})

test('SFTP menus are not customized by tab or pane settings', async () => {
    const service = Object.assign(new Service(), {
        config: { store: { contextMenu: { disabledPaneItems: ['copy'] } } },
        getCommands: async context => {
            assert.equal(context.contextMenu, false)
            return [{ id: 'terminal:copy', label: 'Copy', locations: ['sftp'] }]
        },
    })
    assert.equal((await service.buildContextMenu([{}], 'sftp'))[0].label, 'Copy')
})

test('legacy providers keep explicit editor IDs through the command bridge', () => {
    assert.equal(Command.fromMenuItem({ id: 'plugin:item', label: 'Translated label' })[0].id, 'plugin:item')
})

const CoreClose = loadMethod('../src/commands.ts', 'CoreCommandProvider', 'closeTabOrPane')
const CoreCloseMultiple = loadMethod('../src/commands.ts', 'CoreCommandProvider', 'closeMultiple')

function closeProbe (response = 0) {
    const calls = []
    const probe = {
        app: { tabs: [], closeTab: async (...args) => calls.push(args) },
        config: { store: { contextMenu: { confirmContextMenuClose: true } } },
        translate: { instant: text => text },
        platform: { showMessageBox: async options => {
            calls.push(options.message)
            return { response }
        } },
    }
    return { probe, calls }
}

test('context menu close selects its confirmation setting while hotkeys keep the tab setting', async () => {
    const { probe, calls } = closeProbe()
    const tab = {}
    probe.app.tabs = [tab]
    await CoreClose.prototype.closeTabOrPane.call(probe, tab, true)
    await CoreClose.prototype.closeTabOrPane.call(probe, tab, false)
    assert.deepEqual(calls, [
        [tab, true, false, false, 'contextMenu'],
        [tab, true, false, false, 'tab'],
    ])
})

test('pane context menu cancellation prevents destruction', async () => {
    const { probe, calls } = closeProbe(1)
    const tab = { title: 'Pane', destroy: () => calls.push('destroy') }
    await CoreClose.prototype.closeTabOrPane.call(probe, tab, true)
    assert.deepEqual(calls, ['Close "{name}"?'])
    await CoreClose.prototype.closeTabOrPane.call(probe, tab, false)
    assert.equal(calls.at(-1), 'destroy')
})

test('bulk close confirms once and skips individual prompts; cancellation closes nothing', async () => {
    const tabs = [{}, {}]
    const { probe, calls } = closeProbe()
    await CoreCloseMultiple.prototype.closeMultiple.call(probe, tabs, true)
    assert.deepEqual(calls, ['Close {count} tabs?', ...tabs.map(tab => [tab, true, false, true, 'contextMenu'])])
    const cancelled = closeProbe(1)
    await CoreCloseMultiple.prototype.closeMultiple.call(cancelled.probe, tabs, true)
    assert.deepEqual(cancelled.calls, ['Close {count} tabs?'])
})
