import { exec } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const HOOK_SCRIPT = path.join(__dirname, '..', 'bin', 'tabby-agent.js').replace(/\\/g, '/')
const EVENTS = [
    'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'PermissionRequest', 'PermissionDenied',
    'Notification', 'Elicitation', 'ElicitationResult', 'SubagentStop', 'Stop', 'StopFailure', 'SessionEnd',
]
/** Claude Code warns about events it does not know at every start, so newer ones are only added when it has them */
const NEWER_EVENTS: Record<string, [number, number, number]> = { Interrupt: [2, 1, 335] }
const MARKER = 'tabby-agent.js'
const COMMAND = `node "${HOOK_SCRIPT}" hook claude`

const settingsFile = (): string => path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'settings.json')

function read (): { raw: string, settings: any } {
    const raw = fs.existsSync(settingsFile()) ? fs.readFileSync(settingsFile(), 'utf8') : '{}'
    return { raw, settings: JSON.parse(raw) }
}

/** Writes Claude Code settings, keeping the previous file as settings.json.tabby-agents.bak */
function write (raw: string, settings: any): void {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true })
    fs.writeFileSync(`${settingsFile()}.tabby-agents.bak`, raw)
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2))
}

/** Outdated: installed by a version that used fewer events, or from another folder */
export function claudeHooksState (): 'installed' | 'outdated' | 'missing' {
    try {
        const hooks = read().settings.hooks ?? {}
        if (!JSON.stringify(hooks).includes(MARKER)) {
            return 'missing'
        }
        const current = (event: string) => hooks[event]?.some((e: any) => e.hooks?.some((h: any) => h.command === COMMAND))
        return EVENTS.every(current) ? 'installed' : 'outdated'
    } catch {
        return 'missing'
    }
}

/** Whether a `claude --version` output is at least the given version; false when it can't be read */
export function versionAtLeast (output: string, wanted: number[]): boolean {
    const found = /(\d+)\.(\d+)\.(\d+)/.exec(output)?.slice(1).map(Number)
    const i = found?.findIndex((n, k) => n !== wanted[k]) ?? 0
    return !!found && (i < 0 || found[i] > wanted[i])
}

function claudeVersion (): Promise<string> {
    // Through a shell: npm installs claude as a .cmd on Windows
    return new Promise(resolve => exec('claude --version', { timeout: 5000, windowsHide: true }, (_, stdout) => resolve(stdout)))
}

function withoutOurs (hooks: Record<string, any[]>): Record<string, any[]> {
    return Object.fromEntries(Object.entries(hooks)
        .map(([event, entries]) => [event, entries.filter(e => !JSON.stringify(e).includes(MARKER))] as const)
        .filter(([, entries]) => entries.length))
}

export async function installClaudeHooks (): Promise<void> {
    const version = await claudeVersion()
    const { raw, settings } = read()
    settings.hooks = withoutOurs(settings.hooks ?? {})
    for (const event of [...EVENTS, ...Object.keys(NEWER_EVENTS).filter(e => versionAtLeast(version, NEWER_EVENTS[e]))]) {
        (settings.hooks[event] ??= []).push({ hooks: [{ type: 'command', command: COMMAND, timeout: 5 }] })
    }
    write(raw, settings)
}

export function removeClaudeHooks (): void {
    const { raw, settings } = read()
    settings.hooks = withoutOurs(settings.hooks ?? {})
    write(raw, settings)
}
