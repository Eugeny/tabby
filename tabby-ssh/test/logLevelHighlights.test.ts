import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { findLogLevelMatches } from '../src/services/logLevelHighlights.ts'

describe('terminal log level highlighting', () => {
    it('recognizes common severity and operational states case-insensitively', () => {
        assert.deepEqual(findLogLevelMatches('ERROR warn info DEBUG success HEALTHY RESTARTING'), [
            { level: 'error', start: 0, length: 5 },
            { level: 'warning', start: 6, length: 4 },
            { level: 'info', start: 11, length: 4 },
            { level: 'debug', start: 16, length: 5 },
            { level: 'success', start: 22, length: 7 },
            { level: 'success', start: 30, length: 7 },
            { level: 'pending', start: 38, length: 10 },
        ])
    })

    it('recognizes common container and Kubernetes states without matching substrings', () => {
        assert.deepEqual(findLogLevelMatches('CrashLoopBackOff ImagePullBackOff OOMKilled unhealthy FAILED ERRORING'), [
            { level: 'error', start: 0, length: 16 },
            { level: 'error', start: 17, length: 16 },
            { level: 'error', start: 34, length: 9 },
            { level: 'error', start: 44, length: 9 },
            { level: 'error', start: 54, length: 6 },
        ])
    })

    it('highlights natural-language failures from service logs', () => {
        assert.deepEqual(findLogLevelMatches('could not get terminal name: -22; failed to get terminal attributes; restart job'), [
            { level: 'error', start: 0, length: 9 },
            { level: 'error', start: 34, length: 6 },
            { level: 'pending', start: 69, length: 7 },
        ])
    })

    it('recognizes syslog severity aliases without matching substrings', () => {
        assert.deepEqual(findLogLevelMatches('level=critical WARNING NOTICE trace FATAL ERRORING'), [
            { level: 'error', start: 6, length: 8 },
            { level: 'warning', start: 15, length: 7 },
            { level: 'info', start: 23, length: 6 },
            { level: 'debug', start: 30, length: 5 },
            { level: 'error', start: 36, length: 5 },
        ])
    })
})
