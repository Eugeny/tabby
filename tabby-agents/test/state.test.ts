import assert from 'node:assert/strict'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { findManifest } from '../src/manifests.ts'
import { nextState, readScreen, screenActivity, shouldNotify, tabState, turnEnded, turnStarted } from '../src/state.ts'
import { shellEnv } from '../src/server.ts'

describe('state transitions', () => {
    it('becomes done when finishing out of view, idle when watched', () => {
        assert.equal(nextState('working', 'idle', false), 'done')
        assert.equal(nextState('blocked', 'idle', false), 'done')
        assert.equal(nextState('working', 'idle', true), 'idle')
    })

    it('keeps done until seen and ignores repeats', () => {
        assert.equal(nextState('done', 'idle', false), null)
        assert.equal(nextState('done', 'idle', true), null)
        assert.equal(nextState('working', 'working', false), null)
        assert.equal(nextState('done', 'working', false), 'working')
        assert.equal(nextState('idle', 'blocked', true), 'blocked')
    })

    it('starts a turn on working from rest and ends it on rest from busy', () => {
        assert.ok(turnStarted('idle', 'working'))
        assert.ok(turnStarted('done', 'working'))
        assert.ok(!turnStarted('blocked', 'working'))
        assert.ok(turnEnded('working', 'done'))
        assert.ok(turnEnded('blocked', 'idle'))
        assert.ok(!turnEnded('working', 'blocked'))
    })

    it('notifies only for input or finish out of view', () => {
        assert.ok(shouldNotify('blocked', false))
        assert.ok(shouldNotify('done', false))
        assert.ok(!shouldNotify('blocked', true))
        assert.ok(!shouldNotify('working', false))
    })

    it('colors a tab by its most urgent agent', () => {
        assert.equal(tabState(['working', 'done', 'idle']), 'done')
        assert.equal(tabState(['working', 'blocked']), 'blocked')
        assert.equal(tabState(['idle']), undefined)
    })
})

describe('screen reading', () => {
    const claude = findManifest('claude')

    it('reads a permission question with what needs approval', () => {
        const text = '╭──────────────╮\n│ Bash command │\n│  rm -rf build │\n│ Do you want to proceed? │\n│ ❯ 1. Yes │\n'
        assert.deepEqual(readScreen(claude, text, 'working'), { state: 'blocked', activity: 'Bash command · rm -rf build · Do you want to proceed?' })
    })

    it('reads the working line without the spinner and the interrupt hint', () => {
        assert.deepEqual(readScreen(claude, '✻ Running tests… (esc to interrupt)\n', 'idle'), { state: 'working', activity: 'Running tests…' })
    })

    it('keeps the last activity when idle, except after a question', () => {
        assert.deepEqual(readScreen(claude, '> \n? for shortcuts\n', 'working', 'Running tests…'), { state: 'idle', activity: 'Running tests…' })
        assert.deepEqual(readScreen(claude, '> \n', 'blocked', 'Approve: rm'), { state: 'idle', activity: undefined })
        assert.equal(screenActivity('nothing here', /esc to interrupt/, 0), undefined)
    })
})

describe('shell environment', () => {
    const bin = path.join('opt', 'tabby-agents', 'bin')
    const vars = { TABBY_AGENT_PANE: 'p1', TABBY_AGENT_SOCK: 's', TABBY_AGENT_TOKEN: 't' }

    it('adds the pane variables and appends the CLI to PATH, keeping its spelling', () => {
        const env = shellEnv({ Path: ['a', 'b'].join(path.delimiter), HOME: 'h' }, vars, bin)
        assert.equal(env.Path, ['a', 'b', bin].join(path.delimiter))
        assert.equal(env.PATH, undefined)
        assert.equal(env.TABBY_AGENT_TOKEN, 't')
        assert.equal(env.HOME, 'h')
    })

    it('does not add the CLI twice', () => {
        const once = shellEnv({ PATH: 'a' }, vars, bin)
        assert.equal(shellEnv(once, vars, bin).PATH, once.PATH)
    })
})
