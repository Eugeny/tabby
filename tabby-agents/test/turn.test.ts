import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, describe, it, mock } from 'node:test'
import { Pane, openLocal, tracker } from './harness.ts'

const { claudeReport } = createRequire(import.meta.url)('../bin/tabby-agent.js')
/** Hook events and titles of real sessions, recorded with Claude Code 2.1.355: [seconds, kind, payload] */
const sessions: Record<string, [number, 'hook'|'title', any][]> = JSON.parse(fs.readFileSync(new URL('./fixtures/claude-sessions.json', import.meta.url), 'utf8'))
/** Time a hook process needs to deliver its event */
const DELIVERY = 0.06

type Step = [number, 'hook'|'title'|'screen', any]

afterEach(() => mock.timers.reset())

function showScreen (p: Pane, text: string): void {
    const lines = text.split('\n')
    p.terminal.frontend = { xterm: { buffer: { active: { baseY: 0, cursorY: lines.length - 1, getLine: (y: number) => lines[y] === undefined ? undefined : { translateToString: () => lines[y] } } } } }
}

/** Plays a session to the real tracker, in a tab nobody looks at, and returns each state with the second it was shown */
async function play (steps: Step[]): Promise<{ pane: any, states: [number, string][] }> {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
    const p = await openLocal()
    const pane = tracker.panes.get(p.terminal)
    const states: [number, string][] = []
    let now = 0
    const note = () => {
        if (pane.state !== (states.at(-1)?.[1] ?? 'idle')) {
            states.push([Math.round(now * 10) / 10, pane.state])
        }
    }
    const queue = steps.map(([at, kind, payload]) => ({ due: kind === 'hook' ? at + DELIVERY : at, at, kind, payload })).sort((a, b) => a.due - b.due)
    for (const { due, at, kind, payload } of [...queue, { due: queue.at(-1)!.due + 5, at: 0, kind: 'end', payload: null }]) {
        while (now < due - 1e-6) {
            const step = Math.min(0.1, due - now)
            mock.timers.tick(Math.round(step * 1000))
            now += step
            note()
        }
        if (kind === 'title') {
            tracker.onRawTitle(pane, payload)
        } else if (kind === 'screen') {
            showScreen(p, payload)
        } else if (kind === 'hook') {
            const { headless, ...event } = payload
            await tracker.handle({ method: 'report', pane: p.id, agent: 'claude', full: true, ...claudeReport(event), headless: !!headless, at: 1_000_000 + at * 1000 }, p.id)
        }
        note()
    }
    return { pane, states }
}

const names = (states: [number, string][]): string[] => states.map(s => s[1])
const hook = (at: number, hook_event_name: string, more = {}): Step => [at, 'hook', { hook_event_name, session_id: 's1', ...more }]
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })

describe('recorded Claude Code sessions', () => {
    it('stops asking as soon as a tool is approved, not when it finishes', async () => {
        const { states } = await play(sessions.approve)
        assert.deepEqual(names(states), ['working', 'blocked', 'working', 'done'])
        // Approved at 9.8 s, finished at 15.9 s
        assert.ok(states[2][0] <= 10, `${states[2][0]}`)
    })

    it('shows a question until it is answered', async () => {
        assert.deepEqual(names((await play(sessions.ask)).states), ['working', 'blocked', 'working', 'done'])
    })

    it('ends the turn on Esc', async () => {
        const { states } = await play(sessions.esc)
        assert.deepEqual(names(states), ['working', 'done'])
        assert.ok(states[1][0] <= 7.3)
    })

    it('ends the turn on Esc at a question', async () => {
        assert.deepEqual(names((await play(sessions.notif)).states), ['working', 'blocked', 'done'])
    })

    it('keeps working while a background subagent runs', async () => {
        const { pane, states } = await play(sessions.bg)
        assert.deepEqual(names(states), ['working', 'done'])
        assert.ok(states[1][0] >= 10.6)
        assert.equal(pane.task, 'Task')
    })

    it('follows two approvals in a row', async () => {
        assert.deepEqual(names((await play(sessions.par)).states), ['working', 'blocked', 'working', 'blocked', 'working', 'done'])
    })

    it('ignores a claude -p started by the agent', async () => {
        const { states } = await play(sessions.nest)
        assert.deepEqual(names(states), ['working', 'done'])
        assert.ok(states[1][0] >= 7.8)
    })

    it('gets the same states from hooks alone, except that approvals show late', async () => {
        for (const [name, steps] of Object.entries(sessions)) {
            const { states } = await play(steps.filter(s => s[1] === 'hook'))
            assert.equal(states.at(-1)![1], 'done', name)
            mock.timers.reset()
        }
    })
})

describe('turns', () => {
    it('keeps asking while another tool or a subagent finishes', async () => {
        const { pane, states } = await play([
            hook(0, 'UserPromptSubmit'), hook(1, 'PreToolUse', bash('a')), hook(1.1, 'PreToolUse', bash('b')), hook(1.2, 'PermissionRequest', bash('b')),
            hook(2, 'PostToolUse', bash('a')), hook(3, 'PostToolUse', { ...bash('c'), agent_id: 'x' }), hook(3.1, 'SubagentStop', { agent_id: 'x' }),
        ])
        assert.deepEqual(names(states), ['working', 'blocked'])
        assert.equal(pane.activity, 'Approve: $ b')
    })

    it('goes on after a refusal, which no tool event follows', async () => {
        assert.deepEqual(names((await play([hook(0, 'UserPromptSubmit'), hook(1, 'PermissionRequest', bash('b')), hook(5, 'PostToolBatch')])).states), ['working', 'blocked', 'working'])
    })

    it('ends on an API error, with the error as summary', async () => {
        const { pane, states } = await play([hook(0, 'UserPromptSubmit'), hook(3, 'StopFailure', { last_assistant_message: 'API Error: Rate limit reached' })])
        assert.deepEqual(names(states), ['working', 'done'])
        assert.equal(pane.summary, 'API Error: Rate limit reached')
    })

    it('goes on through compaction', async () => {
        assert.deepEqual(names((await play([hook(0, 'UserPromptSubmit'), hook(3, 'SessionStart', { source: 'compact' })])).states), ['working'])
    })

    it('ignores reports overtaken by the end of the turn', async () => {
        assert.deepEqual(names((await play([
            hook(0, 'UserPromptSubmit'), [2, 'hook', { hook_event_name: 'Stop', session_id: 's1' }], [1.99, 'title', 'x'],
            [2.1, 'hook', { hook_event_name: 'SubagentStop', session_id: 's1', agent_id: 'x' }],
        ])).states), ['working', 'done'])
        mock.timers.reset()
        const p = await openLocal()
        const send = (event: string, at: number) => tracker.handle({ method: 'report', pane: p.id, agent: 'claude', full: true, event, at, session: 's1' }, p.id)
        await send('UserPromptSubmit', 1)
        await send('Stop', 3)
        await send('PreToolUse', 2)
        assert.equal(tracker.panes.get(p.terminal).state, 'done')
    })

    it('shows MCP questions', async () => {
        assert.deepEqual(names((await play([hook(0, 'UserPromptSubmit'), hook(1, 'Elicitation'), hook(3, 'ElicitationResult'), hook(4, 'Stop')])).states), ['working', 'blocked', 'working', 'done'])
    })

    it('finds a question no hook reports on the screen once the spinner stops', async () => {
        const { states } = await play([
            hook(0, 'UserPromptSubmit'), [0.1, 'title', '◐ Task'], [3, 'title', '✳ Task'], [3.2, 'screen', 'Network request\nDo you want to allow this connection?\n❯ 1. Yes\nEsc to cancel'], [8, 'title', '◐ Task'], [9, 'title', '✳ Task'], [9, 'screen', '❯ \n? for shortcuts'],
        ])
        assert.deepEqual(names(states), ['working', 'blocked', 'working', 'done'])
    })

    it('keeps the agent across /clear and releases it on exit', async () => {
        const { pane } = await play([hook(0, 'SessionStart', { source: 'startup' }), hook(1, 'SessionEnd', { reason: 'clear' }), hook(2, 'SessionStart', { source: 'clear', session_id: 's2' }), hook(3, 'UserPromptSubmit', { session_id: 's2' })])
        assert.equal(pane.manifest.id, 'claude')
        assert.equal(pane.state, 'working')
        await tracker.handle({ method: 'report', pane: tracker.localId(pane), agent: 'claude', full: true, event: 'SessionEnd', at: Date.now(), session: 's2', detail: 'other' }, tracker.localId(pane))
        assert.equal(pane.manifest, null)
    })
})
