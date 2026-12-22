export interface AgentManifest {
    id: string
    name: string
    /** Logo: inner SVG markup for a 24x24 viewBox */
    logo: string
    /** Matched against child process names of local shells */
    process?: RegExp
    /** Matched against the terminal title (works over SSH too) */
    title?: RegExp
    /** Matched against the bottom of the screen to identify the agent */
    screen?: RegExp
    /** Screen heuristics, used only when the agent has no hook integration */
    working?: RegExp
    blocked?: RegExp
    /** Must also be on screen for `blocked` to count, so that text merely quoting a question does not */
    dialog?: RegExp
    /** A screen that hides the agent's state: keep the last one */
    paused?: RegExp
    /** The line saying what the agent is doing, when it is not the `working` one */
    activity?: RegExp
    /** States shown in the title: more reliable than the screen, and present over SSH */
    titleStates?: { working: RegExp, blocked?: RegExp, idle: RegExp }
}

const ROBOT = (color: string): string =>
    `<g fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 14h.01M15 14h.01"/></g>`

/** A leading symbol agents put in their title as a logo or spinner; stripped since the status dot replaces it */
export const TITLE_GLYPH = /^[^\p{L}\p{N}\s]\s+/u

export const ICON_CLASS = 'tabby-agent-icon'

/** Tabby lets tab icons shrink when tabs are narrow; font icons keep their size, inline SVG logos would not */
export const ICON_STYLE = `
    profile-icon:has(svg.${ICON_CLASS}), .icon:has(> svg.${ICON_CLASS}) { flex: none !important; min-width: 16px !important; width: auto !important; }
`

const FALLBACK_LOGO = ROBOT('#8b949e')

/**
 * A CSS hex color (#rgb, #rgba, #rrggbb, #rrggbbaa) rebuilt from its parsed digits,
 * or undefined. Colors come from user config and end up in HTML, so nothing from
 * the input string is passed through as-is.
 */
export function safeColor (color?: string|null): string|undefined {
    const match = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color ?? '')
    if (!match) {
        return undefined
    }
    return '#' + Array.from(match[1], d => parseInt(d, 16).toString(16)).join('')
}

export const MANIFESTS: AgentManifest[] = [
    {
        id: 'claude',
        name: 'Claude Code',
        logo: '<g stroke="#D97757" stroke-width="2.6" stroke-linecap="round"><path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3L5.3 18.7"/></g>',
        process: /^claude(\.exe)?$/,
        title: /^[✳✻✽✶✢·◐◑◒◓⠁-⣿]\s|claude code/i,
        screen: /\? for shortcuts|Claude Code v\d/,
        working: /esc to interrupt/i,
        blocked: /Do you want to (proceed|make this edit|create|allow)|Would you like to proceed|enter to (select|confirm)\b/i,
        dialog: /esc to cancel|❯\s*1\./i,
        paused: /showing detailed transcript/i,
        activity: /^\s*[*·✢✳✶✻✽]\s+\S.*…/m,
        titleStates: { working: /^[◐◑◒◓⠁-⣿]\s/, idle: /^✳\s/ },
    },
    {
        id: 'codex',
        name: 'Codex',
        logo: '<g fill="none" stroke="#10A37F" stroke-width="1.8"><ellipse cx="12" cy="12" rx="4" ry="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="4" ry="9.5" transform="rotate(120 12 12)"/></g>',
        // npm installs run the native build, e.g. codex-x86_64-pc-windows-msvc.exe
        process: /^codex(-[\w-]+)?(\.exe)?$/,
        screen: /OpenAI Codex|⏎ send/,
        working: /esc to interrupt/i,
        blocked: /Allow command\?|Would you like to (run|make|apply)|Approve\b.*\?/i,
        titleStates: { working: /(^|\s)[⠁-⣿](\s|$)/, blocked: /Action Required/i, idle: /\S/ },
    },
    {
        id: 'gemini',
        name: 'Gemini CLI',
        logo: '<path fill="#4285F4" d="M12 2c0 6 4 10 10 10-6 0-10 4-10 10 0-6-4-10-10-10 6 0 10-4 10-10z"/>',
        process: /^gemini(\.exe)?$/,
        screen: /Gemini CLI|gemini-\d/,
        working: /esc to cancel/i,
        blocked: /Allow execution|Waiting for user confirmation/i,
    },
    {
        id: 'opencode',
        name: 'OpenCode',
        logo: ROBOT('#58a6ff'),
        process: /^opencode(\.exe)?$/,
        working: /esc (to )?interrupt/i,
        blocked: /Permission required|\bAllow\b.*\?/i,
    },
    {
        id: 'copilot',
        name: 'Copilot CLI',
        logo: ROBOT('#a371f7'),
        process: /^copilot(\.exe)?$/,
        working: /esc to (cancel|interrupt)/i,
        blocked: /Do you want to/i,
    },
    {
        id: 'aider',
        name: 'Aider',
        logo: ROBOT('#3fb950'),
        process: /^aider(\.exe)?$/,
        blocked: /\(Y\)es\/\(N\)o/,
    },
]

/** Logo markup for an agent, only ever taken from the built-in manifests */
function logoFor (id: string): string {
    return MANIFESTS.find(x => x.id === id)?.logo ?? FALLBACK_LOGO
}

/** Agent logo, with a status dot when a valid color is given */
export function agentIcon (m: AgentManifest, color?: string): string {
    const dot = safeColor(color)
    const badge = dot ? `<circle cx="19" cy="19" r="5" fill="${dot}" stroke="#1e1e1e" stroke-width="1.5"/>` : ''
    return `<svg class="${ICON_CLASS}" viewBox="0 0 24 24" width="16" height="16" style="width:16px;height:16px;min-width:16px;flex:none;vertical-align:-3px">${logoFor(m.id)}${badge}</svg>`
}

export function findManifest (id: string): AgentManifest {
    return MANIFESTS.find(m => m.id === id) ?? { id, name: id, logo: FALLBACK_LOGO }
}

/** One of our logos, e.g. left in a tab Tabby restored from a previous session */
export function isAgentIcon (icon?: string|null): boolean {
    // Every version of agentIcon starts this way, older ones without the class
    return /^<svg (class="tabby-agent-icon" )?viewBox="0 0 24 24" width="16" height="16"/.test(icon ?? '')
}
