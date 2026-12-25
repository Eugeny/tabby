import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
    buildESXiMetricsCommand,
    buildFreeBSDMetricsCommand,
    buildLinuxMetricsCommand,
    buildMacOSMetricsCommand,
    buildMikroTikMetricsCommand,
    buildOpenWrtMetricsCommand,
    buildWindowsMetricsCommand,
    getMetricsPollIntervalMs,
    parseRouterOSUptime,
    parseSystemMetricsOutput,
} from '../src/services/systemMetrics.ts'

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

    it('parses macOS, FreeBSD, OpenWrt, ESXi, and MikroTik JSON samples', () => {
        assert.deepEqual(parseSystemMetricsOutput('{"platform":"macos","cpuPercent":14,"memoryPercent":62,"diskPercent":48,"uptimeSeconds":12345}'), {
            platform: 'macos',
            cpuPercent: 14,
            memoryPercent: 62,
            diskPercent: 48,
            uptimeSeconds: 12345,
        })
        assert.deepEqual(parseSystemMetricsOutput('{"platform":"freebsd","cpuPercent":8,"memoryPercent":31,"diskPercent":22,"uptimeSeconds":86400}'), {
            platform: 'freebsd',
            cpuPercent: 8,
            memoryPercent: 31,
            diskPercent: 22,
            uptimeSeconds: 86400,
        })
        assert.deepEqual(parseSystemMetricsOutput('{"platform":"openwrt","cpuPercent":4,"memoryPercent":45,"diskPercent":18,"uptimeSeconds":7200}'), {
            platform: 'openwrt',
            cpuPercent: 4,
            memoryPercent: 45,
            diskPercent: 18,
            uptimeSeconds: 7200,
        })
        assert.deepEqual(parseSystemMetricsOutput('{"platform":"esxi","cpuPercent":22,"memoryPercent":68,"diskPercent":35,"uptimeSeconds":604800}'), {
            platform: 'esxi',
            cpuPercent: 22,
            memoryPercent: 68,
            diskPercent: 35,
            uptimeSeconds: 604800,
        })
        assert.deepEqual(parseSystemMetricsOutput('{"platform":"mikrotik","cpuPercent":3,"memoryPercent":29,"diskPercent":14,"uptime":"1w2d03:04:05"}'), {
            platform: 'mikrotik',
            cpuPercent: 3,
            memoryPercent: 29,
            diskPercent: 14,
            uptimeSeconds: 788645,
        })
    })

    it('parses RouterOS uptime strings', () => {
        assert.equal(parseRouterOSUptime('00:05:10'), 310)
        assert.equal(parseRouterOSUptime('2d01:00:00'), 176400)
        assert.equal(parseRouterOSUptime('1w2d03:04:05'), 788645)
        assert.equal(parseRouterOSUptime('invalid'), null)
        assert.equal(parseRouterOSUptime(''), null)
    })

    it('rejects malformed or incomplete output', () => {
        assert.equal(parseSystemMetricsOutput('sh: powershell.exe: not found'), null)
        assert.equal(parseSystemMetricsOutput('{"platform":"linux","cpuPercent":10}'), null)
        assert.equal(parseSystemMetricsOutput('{"platform":"solaris","cpuPercent":10,"memoryPercent":20,"diskPercent":30,"uptimeSeconds":40}'), null)
        assert.equal(parseSystemMetricsOutput('{"platform":"mikrotik","cpuPercent":3,"memoryPercent":29,"diskPercent":14,"uptime":"bad"}'), null)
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
        const openwrt = buildOpenWrtMetricsCommand()
        const macos = buildMacOSMetricsCommand()
        const freebsd = buildFreeBSDMetricsCommand()
        const esxi = buildESXiMetricsCommand()
        const mikrotik = buildMikroTikMetricsCommand()
        const windows = buildWindowsMetricsCommand()
        assert.match(linux, /^sh -c '/)
        assert.match(linux, /uname -s.*Linux/)
        assert.match(linux, /\/etc\/openwrt_release/)
        assert.match(openwrt, /^sh -c '/)
        assert.match(openwrt, /\/etc\/openwrt_release/)
        assert.match(openwrt, /\/overlay/)
        assert.match(macos, /^sh -c '/)
        assert.match(macos, /uname -s.*Darwin/)
        assert.match(macos, /vm_stat/)
        assert.match(freebsd, /^sh -c '/)
        assert.match(freebsd, /uname -s.*FreeBSD/)
        assert.match(freebsd, /kern\.cp_time/)
        assert.match(esxi, /^sh -c '/)
        assert.match(esxi, /uname -s.*VMkernel/)
        assert.match(esxi, /vim-cmd hostsvc\/hostsummary/)
        assert.match(mikrotik, /^:local r \[\/system resource get\];/)
        assert.match(windows, /^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/)
    })

    it('returns platform-appropriate polling intervals', () => {
        assert.equal(getMetricsPollIntervalMs('windows'), 30_000)
        assert.equal(getMetricsPollIntervalMs('esxi'), 20_000)
        assert.equal(getMetricsPollIntervalMs('linux'), 10_000)
        assert.equal(getMetricsPollIntervalMs('openwrt'), 10_000)
        assert.equal(getMetricsPollIntervalMs('macos'), 10_000)
        assert.equal(getMetricsPollIntervalMs('freebsd'), 10_000)
        assert.equal(getMetricsPollIntervalMs('mikrotik'), 10_000)
        assert.equal(getMetricsPollIntervalMs(null), 10_000)
    })
})
