import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const HOOK_SCRIPT = path.join(__dirname, '..', 'bin', 'tabby-agent.js').replace(/\\/g, '/')
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd']
const MARKER = 'tabby-agent.js'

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

export function claudeHooksInstalled (): boolean {
    try {
        return JSON.stringify(read().settings.hooks ?? {}).includes(MARKER)
    } catch {
        return false
    }
}

export function installClaudeHooks (): void {
    const { raw, settings } = read()
    const command = `node "${HOOK_SCRIPT}" hook claude`
    settings.hooks ??= {}
    for (const event of EVENTS) {
        const entries = settings.hooks[event] ??= []
        if (!JSON.stringify(entries).includes(MARKER)) {
            entries.push({ hooks: [{ type: 'command', command, timeout: 5 }] })
        }
    }
    write(raw, settings)
}

export function removeClaudeHooks (): void {
    const { raw, settings } = read()
    settings.hooks = Object.fromEntries(Object.entries<any[]>(settings.hooks ?? {})
        .map(([event, entries]) => [event, entries.filter(e => !JSON.stringify(e).includes(MARKER))])
        .filter(([, entries]) => entries.length))
    write(raw, settings)
}
