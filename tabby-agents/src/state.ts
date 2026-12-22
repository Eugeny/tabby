import { AgentManifest } from './manifests'
import { TitleSignal } from './turn'

export type AgentState = 'idle' | 'working' | 'blocked' | 'done'

/** Tab color priority when a tab holds several agents */
const PRIORITY: AgentState[] = ['blocked', 'done', 'working']

const busy = (s: AgentState): boolean => s === 'working' || s === 'blocked'

/**
 * The state to show after a report or screen scan, or null to keep the current one.
 * Finishing out of view becomes "done", which stays until the user looks (see `seen`).
 */
export function nextState (prev: AgentState, reported: AgentState, inView: boolean): AgentState|null {
    if (reported === 'idle' && prev === 'done') {
        return null
    }
    const next = reported === 'idle' && busy(prev) && !inView ? 'done' : reported
    return next === prev ? null : next
}

export function turnStarted (prev: AgentState, next: AgentState): boolean {
    return next === 'working' && !busy(prev)
}

export function turnEnded (prev: AgentState, next: AgentState): boolean {
    return busy(prev) && !busy(next)
}

/** The most urgent state among a tab's agents, which colors the tab */
export function tabState (states: AgentState[]): AgentState|undefined {
    return PRIORITY.find(s => states.includes(s))
}

/**
 * The screen line behind a state, e.g. "Running tests…" from "✻ Running tests… (esc to interrupt)".
 * For a question, the two lines above it name what needs approval.
 */
export function screenActivity (text: string, pattern: RegExp, linesAbove: number): string|undefined {
    const lines = text.split('\n').filter(l => l.trim())
    const i = lines.findIndex(l => pattern.test(l))
    return i < 0 ? undefined : lines.slice(Math.max(0, i - linesAbove), i + 1)
        .map(l => l.replace(/[│╭╮╰╯─┃━]|\(?esc to [^)]*\)?/gi, '').replace(/^[^\p{L}\p{N}$]+/u, '').trim())
        .filter(Boolean).join(' · ').slice(0, 160) || undefined
}

/** The state a title shows, if the agent puts one there */
export function titleState (m: AgentManifest, title: string): TitleSignal['kind']|undefined {
    const states = m.titleStates
    return states && (['blocked', 'working', 'idle'] as const).find(k => states[k]?.test(title))
}

/**
 * State and activity read from the screen; a cleared question also clears its activity.
 * The title, when it shows a state, outranks text that may be left over from earlier.
 */
export function readScreen (m: AgentManifest, text: string, prev: AgentState, prevActivity?: string, title?: TitleSignal): { state: AgentState, activity?: string } {
    const working = () => ({ state: 'working' as const, activity: screenActivity(text, m.activity ?? m.working ?? /$^/, 0) ?? (prev === 'working' ? prevActivity : undefined) })
    if (title?.kind === 'working') {
        return working()
    }
    if (m.paused?.test(text)) {
        return { state: prev, activity: prevActivity }
    }
    if (title?.kind === 'blocked' || m.blocked?.test(text) && (m.dialog?.test(text) ?? true)) {
        return { state: 'blocked', activity: m.blocked && screenActivity(text, m.blocked, 2) }
    }
    if (m.working?.test(text) && !(title?.kind === 'idle' && title.spun)) {
        return working()
    }
    return { state: 'idle', activity: prev === 'blocked' ? undefined : prevActivity }
}
