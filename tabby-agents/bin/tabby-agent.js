#!/usr/bin/env node
'use strict'
// Talks to the tabby-agents plugin of the Tabby window this shell runs in.
const fs = require('fs')
const net = require('net')
const path = require('path')

const SOCK = process.env.TABBY_AGENT_SOCK
const SELF = process.env.TABBY_AGENT_PANE
const TOKEN = process.env.TABBY_AGENT_TOKEN
const USAGE = `usage:
  tabby-agent list                                  the agent in this pane
  tabby-agent get <pane|self>                       a pane can only address itself
  tabby-agent prompt <pane> <text...> [--wait]      type a prompt into an agent
  tabby-agent wait <pane> [--until s1,s2] [--timeout ms]
  tabby-agent focus <pane>
  tabby-agent report <state> [--agent name] [--activity text] [--task text]   idle|working|blocked|end
  tabby-agent hook <agent>                          agent hook entry point (reads JSON on stdin)`

// Claude Code hook event -> state (null: ignore)
const CLAUDE_STATES = {
    SessionStart: 'idle',
    UserPromptSubmit: 'working',
    PreToolUse: 'working',
    PostToolUse: 'working',
    PermissionRequest: 'blocked',
    Stop: 'idle',
    SessionEnd: 'end',
}

function call (req, timeout = 3000) {
    return new Promise((resolve, reject) => {
        if (!SOCK) {
            return reject(new Error('not inside a Tabby pane (TABBY_AGENT_SOCK is not set)'))
        }
        let buf = ''
        const conn = net.connect(SOCK, () => conn.write(JSON.stringify({ ...req, token: TOKEN }) + '\n'))
        const timer = timeout && setTimeout(() => { conn.destroy(); reject(new Error('timeout')) }, timeout)
        conn.on('data', d => { buf += d })
        conn.on('error', e => { clearTimeout(timer); reject(e) })
        conn.on('end', () => {
            clearTimeout(timer)
            try {
                const res = JSON.parse(buf)
                res && res.error ? reject(new Error(res.error)) : resolve(res)
            } catch (e) { reject(e) }
        })
    })
}

function flag (args, name, fallback) {
    const i = args.indexOf(name)
    return i < 0 ? fallback : args.splice(i, 2)[1]
}

const pane = id => (!id || id === 'self') ? SELF : id
const clip = (s, n = 160) => s && String(s).replace(/\s+/g, ' ').trim().slice(0, n)

/** One line saying what a tool call does, e.g. "$ npm test" or "Editing api.ts" */
function describeTool (name, input = {}) {
    const file = input.file_path || input.notebook_path
    if (input.command) return `$ ${input.command}`
    if (file) return `${name === 'Read' ? 'Reading' : 'Editing'} ${path.basename(file)}`
    if (input.pattern) return `Searching ${input.pattern}`
    if (input.url) return `Fetching ${input.url}`
    if (input.description) return `${name}: ${input.description}`
    return name
}

/** First text of the last assistant message, read from the tail of a Claude Code transcript */
function lastReply (file) {
    try {
        const size = fs.statSync(file).size
        const fd = fs.openSync(file, 'r')
        const buf = Buffer.alloc(Math.min(size, 256 * 1024))
        fs.readSync(fd, buf, 0, buf.length, size - buf.length)
        fs.closeSync(fd)
        for (const line of buf.toString('utf8').split('\n').reverse()) {
            try {
                const entry = JSON.parse(line)
                const text = entry.type === 'assistant' && [].concat(entry.message.content).find(c => c.type === 'text')
                if (text) return clip(text.text)
            } catch { }
        }
    } catch { }
}

async function hook (agent, payload) {
    if (!SOCK || !SELF) {
        return
    }
    if (!payload) {
        payload = ''
        for await (const chunk of process.stdin) payload += chunk
    }
    const ev = JSON.parse(payload || '{}')
    const event = ev.hook_event_name
    const req = { method: 'report', pane: SELF, agent, full: !!event, cwd: ev.cwd }
    if (event === 'Notification') {
        // PermissionRequest already said what needs approval; this one only confirms the state
        req.state = { permission_prompt: 'blocked', idle_prompt: 'idle' }[ev.notification_type]
    } else if (event) {
        req.state = CLAUDE_STATES[event]
        if (event === 'UserPromptSubmit') Object.assign(req, { task: clip(ev.prompt), activity: '', summary: '' })
        if (ev.tool_name) req.activity = clip((event === 'PermissionRequest' ? 'Approve: ' : '') + describeTool(ev.tool_name, ev.tool_input))
        if (event === 'Stop') Object.assign(req, { activity: '', summary: lastReply(ev.transcript_path) })
    } else if (ev.type === 'agent-turn-complete') { // Codex `notify`
        Object.assign(req, { state: 'idle', summary: clip(ev['last-assistant-message']), task: clip([].concat(ev['input-messages'] || []).pop()) })
    }
    if (req.state) {
        await call(req, 1500)
    }
}

async function main (args) {
    const cmd = args.shift()
    switch (cmd) {
        case 'hook':
            // Never disturb the agent: no output, always exit 0
            return hook(args[0] || 'agent', args[1]).catch(() => null)
        case 'list': {
            const rows = await call({ method: 'list' })
            for (const r of rows) console.log([r.pane, r.agent, r.state, r.changes ? `+${r.changes.added} -${r.changes.removed}` : '-', r.activity || r.summary || r.task || r.title, r.pane === SELF ? '(self)' : ''].join('\t'))
            return
        }
        case 'get':
            return console.log(JSON.stringify(await call({ method: 'get', pane: pane(args[0]) })))
        case 'prompt': {
            const wait = args.includes('--wait') && args.splice(args.indexOf('--wait'), 1)
            const target = pane(args.shift())
            await call({ method: 'prompt', pane: target, text: args.join(' ') })
            if (wait) {
                await call({ method: 'wait', pane: target, until: ['working', 'blocked'], timeout: 15000 }, 16000).catch(() => null)
                console.log(JSON.stringify(await call({ method: 'wait', pane: target }, 0)))
            }
            return
        }
        case 'wait': {
            const until = flag(args, '--until', 'idle,done,blocked').split(',')
            const timeout = Number(flag(args, '--timeout', 0))
            return console.log(JSON.stringify(await call({ method: 'wait', pane: pane(args[0]), until, timeout }, timeout && timeout + 1000)))
        }
        case 'focus':
            return call({ method: 'focus', pane: pane(args[0]) })
        case 'report': {
            const agent = flag(args, '--agent', 'agent')
            const activity = flag(args, '--activity')
            const task = flag(args, '--task')
            return call({ method: 'report', pane: SELF, agent, state: args[0], activity, task, full: true })
        }
        default:
            console.error(USAGE)
            process.exitCode = 2
    }
}

main(process.argv.slice(2)).catch(e => {
    console.error(`tabby-agent: ${e.message}`)
    process.exitCode = 1
})
