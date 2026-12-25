export type LogLevelHighlight = 'error'|'warning'|'info'|'debug'|'success'|'pending'

export interface LogLevelMatch {
    level: LogLevelHighlight
    start: number
    length: number
}

const levelPattern = /\b(COULD\s+NOT|CRASHLOOPBACKOFF|IMAGEPULLBACKOFF|ERRIMAGEPULL|OOMKILLED|FATAL|CRITICAL|UNHEALTHY|FAILURE|FAILED|ERROR|ERR|WARNING|WARN|DEGRADED|RESTARTING|RESTART|TERMINATING|PENDING|STARTING|WAITING|RETRY|TIMEOUT|QUEUED|BACKOFF|DOWN|NOTICE|NORMAL|INFO|DEBUG|TRACE|SUCCEEDED|SUCCESS|PASSED|HEALTHY|READY|RUNNING|ACTIVE|COMPLETED|DONE)\b/gi

function getLevel (label: string): LogLevelHighlight {
    switch (label.toUpperCase()) {
        case 'FATAL':
        case 'CRITICAL':
        case 'UNHEALTHY':
        case 'FAILURE':
        case 'FAILED':
        case 'COULD NOT':
        case 'DOWN':
        case 'CRASHLOOPBACKOFF':
        case 'IMAGEPULLBACKOFF':
        case 'ERRIMAGEPULL':
        case 'OOMKILLED':
        case 'ERROR':
        case 'ERR':
            return 'error'
        case 'WARNING':
        case 'WARN':
            return 'warning'
        case 'DEGRADED':
        case 'RESTARTING':
        case 'RESTART':
        case 'TERMINATING':
        case 'PENDING':
        case 'STARTING':
        case 'WAITING':
        case 'RETRY':
        case 'TIMEOUT':
        case 'QUEUED':
        case 'BACKOFF':
            return 'pending'
        case 'NOTICE':
        case 'NORMAL':
        case 'INFO':
            return 'info'
        case 'DEBUG':
        case 'TRACE':
            return 'debug'
        case 'SUCCEEDED':
        case 'SUCCESS':
        case 'PASSED':
        case 'HEALTHY':
        case 'READY':
        case 'RUNNING':
        case 'ACTIVE':
        case 'COMPLETED':
        case 'DONE':
            return 'success'
        default:
            return 'info'
    }
}

export function findLogLevelMatches (text: string): LogLevelMatch[] {
    const matches: LogLevelMatch[] = []
    for (const match of text.matchAll(levelPattern)) {
        if (match.index === undefined) {
            continue
        }
        matches.push({
            level: getLevel(match[0]),
            start: match.index,
            length: match[0].length,
        })
    }
    return matches
}
