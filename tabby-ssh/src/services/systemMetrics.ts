export interface SystemMetrics {
    platform: 'linux'|'macos'|'freebsd'|'windows'
    cpuPercent: number
    memoryPercent: number
    diskPercent: number
    uptimeSeconds: number
}

const SUPPORTED_PLATFORMS = new Set<SystemMetrics['platform']>(['linux', 'macos', 'freebsd', 'windows'])

function clampPercent (value: number): number {
    return Math.round(Math.max(0, Math.min(100, value)))
}

const linuxMetricsScript = `
[ "$(uname -s)" = "Linux" ] || exit 1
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

const macOSMetricsScript = `
[ "$(uname -s)" = "Darwin" ] || exit 1
LC_ALL=C
export LC_ALL
cpu=$(top -l 2 -n 0 -s 1 2>/dev/null | awk '/CPU usage:/ { line=$0 } END { if (match(line, /[0-9.]+% idle/)) { idle=substr(line, RSTART, RLENGTH); gsub(/% idle/, "", idle); printf "%.0f", 100-idle } else print 0 }')
total_mem=$(sysctl -n hw.memsize 2>/dev/null)
memory=$(vm_stat 2>/dev/null | awk -v total="$total_mem" '/page size of/ { match($0, /[0-9]+/); pagesize=substr($0, RSTART, RLENGTH) } /Pages active:/ { gsub(/\\./, "", $3); active=$3 } /Pages wired down:/ { gsub(/\\./, "", $4); wired=$4 } /Pages occupied by compressor:/ { gsub(/\\./, "", $5); comp=$5 } END { if (total > 0 && pagesize > 0) printf "%.0f", 100*(active+wired+comp)*pagesize/total; else print 0 }')
disk=$(df -P / 2>/dev/null | awk 'NR == 2 { gsub(/%/, "", $5); print $5 }')
boot=$(sysctl -n kern.boottime 2>/dev/null | awk '{ for (i=1; i<=NF; i++) if ($i=="sec") { v=$(i+2); gsub(/,/, "", v); print v; exit } }')
now=$(date +%s)
uptime=$(awk -v now="$now" -v boot="$boot" 'BEGIN { if (now > boot && boot > 0) printf "%.0f", now-boot; else print 0 }')
printf '{"platform":"macos","cpuPercent":%s,"memoryPercent":%s,"diskPercent":%s,"uptimeSeconds":%s}\n' "\${cpu:-0}" "\${memory:-0}" "\${disk:-0}" "\${uptime:-0}"
`.trim()

const freeBSDMetricsScript = `
[ "$(uname -s)" = "FreeBSD" ] || exit 1
LC_ALL=C
export LC_ALL
cpu_before=$(sysctl -n kern.cp_time 2>/dev/null)
sleep 1
cpu_after=$(sysctl -n kern.cp_time 2>/dev/null)
cpu=$(awk -v before="$cpu_before" -v after="$cpu_after" 'BEGIN { split(before,a); split(after,b); total=0; for (i=1; i<=5; i++) total+=(b[i]-a[i]); idle=b[5]-a[5]; if (total > 0) printf "%.0f", 100*(total-idle)/total; else print 0 }')
total_mem=$(sysctl -n hw.physmem 2>/dev/null)
page_size=$(sysctl -n vm.stats.vm.v_page_size 2>/dev/null)
free_pages=$(sysctl -n vm.stats.vm.v_free_count 2>/dev/null)
inactive_pages=$(sysctl -n vm.stats.vm.v_inactive_count 2>/dev/null)
cache_pages=$(sysctl -n vm.stats.vm.v_cache_count 2>/dev/null || echo 0)
memory=$(awk -v total="$total_mem" -v ps="$page_size" -v f="$free_pages" -v i="$inactive_pages" -v c="$cache_pages" 'BEGIN { if (total > 0 && ps > 0) { used=total-(f+i+c)*ps; if (used < 0) used=0; printf "%.0f", 100*used/total } else print 0 }')
disk=$(df -P / 2>/dev/null | awk 'NR == 2 { gsub(/%/, "", $5); print $5 }')
boot=$(sysctl -n kern.boottime 2>/dev/null | awk '{ for (i=1; i<=NF; i++) if ($i=="sec") { v=$(i+2); gsub(/,/, "", v); print v; exit } }')
now=$(date +%s)
uptime=$(awk -v now="$now" -v boot="$boot" 'BEGIN { if (now > boot && boot > 0) printf "%.0f", now-boot; else print 0 }')
printf '{"platform":"freebsd","cpuPercent":%s,"memoryPercent":%s,"diskPercent":%s,"uptimeSeconds":%s}\n' "\${cpu:-0}" "\${memory:-0}" "\${disk:-0}" "\${uptime:-0}"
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

export function buildMacOSMetricsCommand (): string {
    return `sh -c ${quotePosix(macOSMetricsScript)}`
}

export function buildFreeBSDMetricsCommand (): string {
    return `sh -c ${quotePosix(freeBSDMetricsScript)}`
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
            if (!SUPPORTED_PLATFORMS.has(value.platform)) {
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
