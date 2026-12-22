import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, describe, it } from 'node:test'
import './harness.ts'

describe('tab icon setting', () => {
    let sync: any
    let restore: any
    const store = (showLogos: boolean, showTabProfileIcon: boolean, tabIconsEnabled = false): any => ({ store: { agents: { showLogos, tabIconsEnabled }, terminal: { showTabProfileIcon } } })

    before(async () => {
        ({ syncTabIcons: sync, restoreTabIcons: restore } = await import('../src/settings.ts'))
    })

    it('is never changed while logos are off', () => {
        for (const c of [store(false, false), store(false, true), store(false, true, true)]) {
            const was = c.store.terminal.showTabProfileIcon
            sync(c)
            assert.equal(c.store.terminal.showTabProfileIcon, was)
        }
    })

    it('comes on with logos and goes back when the user turns them off, unless it was on before', () => {
        const c = store(true, false)
        sync(c)
        assert.equal(c.store.terminal.showTabProfileIcon, true)
        restore(c)
        assert.equal(c.store.terminal.showTabProfileIcon, false)
        const own = store(true, true)
        sync(own)
        restore(own)
        assert.equal(own.store.terminal.showTabProfileIcon, true)
    })
})

describe('Claude Code hooks', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-agents-hooks-'))
    const file = path.join(dir, 'settings.json')
    const previous = process.env.CLAUDE_CONFIG_DIR
    const own = { model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }
    let hooks: any

    before(async () => {
        process.env.CLAUDE_CONFIG_DIR = dir
        fs.writeFileSync(file, JSON.stringify(own))
        hooks = await import('../src/hooks.ts')
    })

    after(() => {
        if (previous === undefined) {
            delete process.env.CLAUDE_CONFIG_DIR
        } else {
            process.env.CLAUDE_CONFIG_DIR = previous
        }
        fs.rmSync(dir, { recursive: true })
    })

    it('installs next to the user\'s hooks and removes only its own', async () => {
        assert.equal(hooks.claudeHooksState(), 'missing')
        await hooks.installClaudeHooks()
        assert.equal(hooks.claudeHooksState(), 'installed')
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop.length, 2)
        hooks.removeClaudeHooks()
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), own)
    })

    it('offers an update for hooks of an older version or another folder, without doubling them', async () => {
        const old = { hooks: [{ type: 'command', command: 'node "/old/bin/tabby-agent.js" hook claude' }] }
        fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [old], SessionStart: [old] } }))
        assert.equal(hooks.claudeHooksState(), 'outdated')
        await hooks.installClaudeHooks()
        assert.equal(hooks.claudeHooksState(), 'installed')
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop.length, 1)
    })

    it('compares versions', () => {
        assert.ok(hooks.versionAtLeast('2.1.355 (Claude Code)', [2, 1, 335]))
        assert.ok(hooks.versionAtLeast('2.1.335', [2, 1, 335]))
        assert.ok(hooks.versionAtLeast('3.0.0', [2, 1, 335]))
        assert.ok(!hooks.versionAtLeast('2.1.334', [2, 1, 335]))
        assert.ok(!hooks.versionAtLeast('', [2, 1, 335]))
    })
})
