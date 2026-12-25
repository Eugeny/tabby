export interface SystemMetrics {
    platform: 'linux'|'windows'
    cpuPercent: number
    memoryPercent: number
    diskPercent: number
    uptimeSeconds: number
}

function clampPercent (value: number): number {
    return Math.round(Math.max(0, Math.min(100, value)))
}

const linuxMetricsScript = `
LC_ALL=C
export LC_ALL
cpu_before=$(awk '/^cpu / { idle=$5+$6; total=0; for (i=2; i<=NF; i++) total+=$i; print total, idle; exit }' /proc/stat)
sleep 1
cpu_after=$(awk '/^cpu / { idle=$5+$6; total=0; for (i=2; i<=NF; i++) total+=$i; print total, idle; exit }' /proc/stat)
cpu=$(awk -v before="$cpu_before" -v after="$cpu_after" 'BEGIN { split(before,a); split(after,b); total=b[1]-a[1]; idle=(b[2]-a[2]); if (total > 0) printf "%.0f", 100*(total-idle)/total; else print 0 }')
memory=$(awk '$1 == "MemTotal:" { total=$2 } $1 == "MemAvailable:" { available=$2 } END { if (total > 0 && available >= 0) printf "%.0f", 100*(total-available)/total; else print 0 }' /proc/meminfo)
disk=$(df -P / 2>/dev/null | awk 'NR == 2 { gsub(/%/, "", $5); print $5 }')
uptime=$(awk 'NR == 1 { printf "%.0f", $1 }' /proc/uptime)
printf '{"platform":"linux","cpuPercent":%s,"memoryPercent":%s,"diskPercent":%s,"uptimeSeconds":%s}\n' "\${cpu:-0}" "\${memory:-0}" "\${disk:-0}" "\${uptime:-0}"
`.trim()

const windowsMetricsScript = `
$ErrorActionPreference = 'Stop'
$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$os = Get-CimInstance Win32_OperatingSystem
$disk = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='{0}'" -f $env:SystemDrive)
$cpuPercent = [math]::Round([double]$cpu)
$memoryPercent = [math]::Round((($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) * 100) / $os.TotalVisibleMemorySize)
$diskPercent = [math]::Round((($disk.Size - $disk.FreeSpace) * 100) / $disk.Size)
$uptimeSeconds = [math]::Floor(((Get-Date).ToUniversalTime() - $os.LastBootUpTime.ToUniversalTime()).TotalSeconds)
[pscustomobject]@{ platform = 'windows'; cpuPercent = $cpuPercent; memoryPercent = $memoryPercent; diskPercent = $diskPercent; uptimeSeconds = $uptimeSeconds } | ConvertTo-Json -Compress
`.trim()

function quotePosix (value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`
}

export function buildLinuxMetricsCommand (): string {
    return `sh -c ${quotePosix(linuxMetricsScript)}`
}

export function buildWindowsMetricsCommand (): string {
    const encodedScript = Buffer.from(windowsMetricsScript, 'utf16le').toString('base64')
    return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encodedScript}`
}

export function parseSystemMetricsOutput (output: string): SystemMetrics|null {
    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    for (const line of lines.reverse()) {
        if (!line.startsWith('{')) {
            continue
        }
        try {
            const value = JSON.parse(line)
            if (value.platform !== 'linux' && value.platform !== 'windows') {
                continue
            }
            const fields = [value.cpuPercent, value.memoryPercent, value.diskPercent, value.uptimeSeconds]
            if (!fields.every(field => typeof field === 'number' && Number.isFinite(field))) {
                continue
            }
            return {
                platform: value.platform,
                cpuPercent: clampPercent(value.cpuPercent),
                memoryPercent: clampPercent(value.memoryPercent),
                diskPercent: clampPercent(value.diskPercent),
                uptimeSeconds: Math.max(0, Math.floor(value.uptimeSeconds)),
            }
        } catch { }
    }
    return null
}
