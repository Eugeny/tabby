import { AgentState } from './state'

/** What an agent's title says, e.g. Claude Code's spinner. `spun` once a spinner was seen: only then does its absence mean anything */
export interface TitleSignal {
    kind: 'working' | 'blocked' | 'idle'
    /** When the title last changed kind */
    since: number
    spun: boolean
}

/** A Claude Code hook event, as forwarded by `tabby-agent hook` */
export interface HookEvent {
    event: string
    /** When the hook process started: reports can arrive out of order */
    at: number
    session?: string
    /** Set for events inside a subagent */
    agentId?: string
    /** Sent by `claude -p` or an SDK, not by the agent the user sees */
    headless?: boolean
    /** Identifies a tool call: permission requests carry no tool_use_id */
    key?: string
    /** SessionStart source, SessionEnd reason or Notification type */
    detail?: string
    /** Background subagents and workflows still running at a Stop */
    background?: number
}

/** The pane's current turn, built up from hook events */
export interface Turn {
    session?: string
    /** When the turn last started or ended */
    at: number
    running: boolean
    background: number
    /** Questions waiting for the user, by tool call */
    waiting: Map<string, { at: number, agentId?: string }>
}

/** A question only known from a notification, such as a sandboxed command's network request */
const NOTICE = 'notice'
const ELICITATION = 'elicitation'

export function newTurn (): Turn {
    return { at: 0, running: false, background: 0, waiting: new Map() }
}

/** Whether an event is about the agent in the pane. An agent started by that agent inherits its environment and reports here too */
export function isOwner (turn: Turn, e: HookEvent): boolean {
    if (!turn.session || !e.session || turn.session === e.session) {
        return true
    }
    return !e.headless && !turn.running && ['SessionStart', 'UserPromptSubmit'].includes(e.event)
}

function mark (turn: Turn, at: number, running: boolean, background = 0): void {
    Object.assign(turn, { at, running, background })
}

function clearWaiting (turn: Turn, agentId?: string): void {
    for (const [key, w] of turn.waiting) {
        if (w.agentId === agentId) {
            turn.waiting.delete(key)
        }
    }
}

function applyNotification (turn: Turn, e: HookEvent, late: boolean): void {
    if (late) {
        return
    }
    switch (e.detail) {
        case 'permission_prompt':
            // Usually repeats a PermissionRequest
            if (!turn.waiting.size) {
                turn.waiting.set(NOTICE, { at: e.at })
            }
            break
        case 'elicitation_dialog':
        case 'elicitation_url_dialog':
            turn.waiting.set(ELICITATION, { at: e.at })
            break
        case 'elicitation_complete':
        case 'elicitation_response':
            turn.waiting.delete(ELICITATION)
            break
        case 'idle_prompt':
            turn.waiting.clear()
            mark(turn, e.at, false)
            break
        default:
    }
}

/** Applies an event of the pane's own session. Returns false once the agent has exited */
export function applyEvent (turn: Turn, e: HookEvent): boolean {
    const joined = !turn.session
    turn.session = e.session ?? turn.session
    // A report overtaken by the turn's start or end can still answer a question, but not change the turn
    const late = e.at < turn.at
    switch (e.event) {
        case 'SessionStart':
            // Compaction restarts the session in the middle of a turn
            if (e.detail !== 'compact' && !late) {
                turn.waiting.clear()
                mark(turn, e.at, false)
            }
            break
        case 'UserPromptSubmit':
            if (!late) {
                turn.waiting.clear()
                mark(turn, e.at, true)
            }
            break
        case 'PermissionRequest':
        case 'Elicitation':
            if (!late) {
                turn.waiting.set(e.event === 'Elicitation' ? ELICITATION : e.key ?? NOTICE, { at: e.at, agentId: e.agentId })
            }
            break
        case 'PreToolUse':
        case 'PostToolUse':
        case 'PostToolUseFailure':
        case 'PermissionDenied':
            turn.waiting.delete(NOTICE)
            if (e.event !== 'PreToolUse' && e.key) {
                turn.waiting.delete(e.key)
            }
            // Tools also start a turn nobody prompted, e.g. when a monitor wakes the agent
            if (!e.agentId && !late && (joined || e.event === 'PreToolUse')) {
                turn.running = true
            }
            break
        case 'ElicitationResult':
            turn.waiting.delete(ELICITATION)
            break
        case 'PostToolBatch':
        case 'SubagentStop':
            clearWaiting(turn, e.agentId)
            break
        case 'Notification':
            applyNotification(turn, e, late)
            break
        case 'Stop':
            if (!late) {
                clearWaiting(turn)
                mark(turn, e.at, false, e.background)
            }
            break
        case 'StopFailure':
        case 'Interrupt':
            if (!late) {
                turn.waiting.clear()
                mark(turn, e.at, false)
            }
            break
        case 'SessionEnd':
            turn.waiting.clear()
            mark(turn, e.at, false)
            turn.session = undefined
            // The same agent carries on with another session
            return e.detail === 'clear' || e.detail === 'resume'
    }
    return true
}

/** Applies a plain state from `tabby-agent report` */
export function applyState (turn: Turn, state: AgentState, at: number): void {
    turn.waiting.clear()
    mark(turn, at, state === 'working' || state === 'blocked')
    if (state === 'blocked') {
        turn.waiting.set(NOTICE, { at })
    }
}

/**
 * The turn's state. The title fills in what hooks never report: no hook fires when the user approves a tool,
 * but the spinner resumes at once. An "idle" while the turn is still running comes from the title alone.
 */
export function turnState (turn: Turn, title?: TitleSignal): AgentState {
    if (title?.kind === 'working') {
        for (const [key, w] of turn.waiting) {
            if (w.at < title.since) {
                turn.waiting.delete(key)
            }
        }
    }
    if (turn.waiting.size) {
        return 'blocked'
    }
    const titleIsNews = !!title && title.since > turn.at
    if (titleIsNews && title.kind === 'working') {
        return 'working'
    }
    if (turn.running || turn.background) {
        return titleIsNews && title.kind === 'idle' && title.spun ? 'idle' : 'working'
    }
    return 'idle'
}
