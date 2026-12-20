import { AgentManifest } from './manifests'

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

/** Notify when the agent needs input or finished, unless the user is already looking at it */
export function shouldNotify (next: AgentState, inView: boolean): boolean {
    return (next === 'blocked' || next === 'done') && !inView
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

/** State and activity read from the screen; a cleared question also clears its activity */
export function readScreen (m: AgentManifest, text: string, prev: AgentState, prevActivity?: string): { state: AgentState, activity?: string } {
    if (m.blocked?.test(text)) {
        return { state: 'blocked', activity: screenActivity(text, m.blocked, 2) }
    }
    if (m.working?.test(text)) {
        return { state: 'working', activity: screenActivity(text, m.working, 0) }
    }
    return { state: 'idle', activity: prev === 'blocked' ? undefined : prevActivity }
}
