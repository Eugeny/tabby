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
const Service = loadMethod('../src/services/commands.service.ts', 'CommandService', 'buildContextMenu', { firstBy })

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
