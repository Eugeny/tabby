import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildLinuxMetricsCommand, buildWindowsMetricsCommand, parseSystemMetricsOutput } from '../src/services/systemMetrics.ts'

describe('SSH host system metrics', () => {
    it('parses a JSON sample after command noise', () => {
        assert.deepEqual(parseSystemMetricsOutput([
            'PowerShell startup text',
            '{"platform":"windows","cpuPercent":26,"memoryPercent":73,"diskPercent":41,"uptimeSeconds":90061}',
        ].join('\r\n')), {
            platform: 'windows',
            cpuPercent: 26,
            memoryPercent: 73,
            diskPercent: 41,
            uptimeSeconds: 90061,
        })
    })

    it('rejects malformed or incomplete output', () => {
        assert.equal(parseSystemMetricsOutput('sh: powershell.exe: not found'), null)
        assert.equal(parseSystemMetricsOutput('{"platform":"linux","cpuPercent":10}'), null)
        assert.equal(parseSystemMetricsOutput('{"platform":"macos","cpuPercent":10,"memoryPercent":20,"diskPercent":30,"uptimeSeconds":40}'), null)
    })

    it('clamps percentages and normalizes negative uptime', () => {
        assert.deepEqual(parseSystemMetricsOutput('{"platform":"linux","cpuPercent":130,"memoryPercent":-2,"diskPercent":45.6,"uptimeSeconds":-1}'), {
            platform: 'linux',
            cpuPercent: 100,
            memoryPercent: 0,
            diskPercent: 46,
            uptimeSeconds: 0,
        })
    })

    it('builds bounded platform-specific commands without interpolating host data', () => {
        const linux = buildLinuxMetricsCommand()
        const windows = buildWindowsMetricsCommand()
        assert.match(linux, /^sh -c '/)
        assert.match(linux, /\/proc\/stat/)
        assert.match(windows, /^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/)
    })
})
