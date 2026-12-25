export interface SystemMetrics {
    platform: 'linux'|'openwrt'|'macos'|'freebsd'|'esxi'|'windows'|'mikrotik'
    cpuPercent: number
    memoryPercent: number
    diskPercent: number
    uptimeSeconds: number
}

const SUPPORTED_PLATFORMS = new Set<SystemMetrics['platform']>(['linux', 'openwrt', 'macos', 'freebsd', 'esxi', 'windows', 'mikrotik'])

export function getMetricsPollIntervalMs (platform: SystemMetrics['platform']|null): number {
    switch (platform) {
        case 'windows':
            return 30_000
        case 'esxi':
            return 20_000
        default:
            return 10_000
    }
}

export function parseRouterOSUptime (value: string): number|null {
    const match = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+):(\d+):(\d+))?$/.exec(value.trim())
    if (!match || (!match[1] && !match[2] && !match[3])) {
        return null
    }
    const weeks = Number(match[1] || 0)
    const days = Number(match[2] || 0)
    const hours = Number(match[3] || 0)
    const minutes = Number(match[4] || 0)
    const seconds = Number(match[5] || 0)
    return (((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds
}

function clampPercent (value: number): number {
    return Math.round(Math.max(0, Math.min(100, value)))
}

const linuxMetricsScript = `
[ "$(uname -s)" = "Linux" ] && [ ! -f /etc/openwrt_release ] || exit 1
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

const openWrtMetricsScript = `
[ -f /etc/openwrt_release ] || exit 1
LC_ALL=C
export LC_ALL
cpu_before=$(awk '/^cpu / { idle=$5+$6; total=0; for (i=2; i<=NF; i++) total+=$i; print total, idle; exit }' /proc/stat)
sleep 1
cpu_after=$(awk '/^cpu / { idle=$5+$6; total=0; for (i=2; i<=NF; i++) total+=$i; print total, idle; exit }' /proc/stat)
cpu=$(awk -v before="$cpu_before" -v after="$cpu_after" 'BEGIN { split(before,a); split(after,b); total=b[1]-a[1]; idle=(b[2]-a[2]); if (total > 0) printf "%.0f", 100*(total-idle)/total; else print 0 }')
memory=$(awk '$1 == "MemTotal:" { total=$2 } $1 == "MemAvailable:" { avail=$2; has_avail=1 } $1 == "MemFree:" { free=$2 } $1 == "Buffers:" { buf=$2 } $1 == "Cached:" { cached=$2 } END { if (total > 0) { available=has_avail ? avail : free+buf+cached; if (available < 0) available=0; printf "%.0f", 100*(total-available)/total } else print 0 }' /proc/meminfo)
disk=$( (df -P /overlay 2>/dev/null || df -P / 2>/dev/null || df / 2>/dev/null) | awk 'NR == 2 { gsub(/%/, "", $5); print $5 }')
uptime=$(awk 'NR == 1 { printf "%.0f", $1 }' /proc/uptime)
printf '{"platform":"openwrt","cpuPercent":%s,"memoryPercent":%s,"diskPercent":%s,"uptimeSeconds":%s}\n' "\${cpu:-0}" "\${memory:-0}" "\${disk:-0}" "\${uptime:-0}"
`.trim()

const esxiMetricsScript = `
[ "$(uname -s)" = "VMkernel" ] || exit 1
summary=$(vim-cmd hostsvc/hostsummary 2>/dev/null) || exit 1
metrics=$(printf '%s\n' "$summary" | awk '
  /overallCpuUsage =/ { gsub(/[^0-9]/, "", $3); cpu_used=$3 }
  /numCpuCores =/ { gsub(/[^0-9]/, "", $3); cores=$3 }
  /cpuMhz =/ { gsub(/[^0-9]/, "", $3); mhz=$3 }
  /overallMemoryUsage =/ { gsub(/[^0-9]/, "", $3); mem_used=$3 }
  /memorySize =/ { gsub(/[^0-9]/, "", $3); mem_total_bytes=$3 }
  /uptime =/ { gsub(/[^0-9]/, "", $3); uptime=$3 }
  END {
    cpu_total=cores*mhz
    cpu=(cpu_total > 0) ? 100*cpu_used/cpu_total : 0
    mem_total=mem_total_bytes/1048576
    mem=(mem_total > 0) ? 100*mem_used/mem_total : 0
    printf "%.0f %.0f %.0f", cpu, mem, (uptime > 0 ? uptime : 0)
  }
')
set -- $metrics
cpu="\${1:-0}"
memory="\${2:-0}"
uptime="\${3:-0}"
disk=$(df 2>/dev/null | awk 'NR > 1 && $6 == "/" { gsub(/%/, "", $5); print $5; exit }')
printf '{"platform":"esxi","cpuPercent":%s,"memoryPercent":%s,"diskPercent":%s,"uptimeSeconds":%s}\n' "$cpu" "$memory" "\${disk:-0}" "$uptime"
`.trim()

const mikroTikMetricsCommand = ':local r [/system resource get]; :local c ($r->"cpu-load"); :local tm ($r->"total-memory"); :local fm ($r->"free-memory"); :local th ($r->"total-hdd-space"); :local fh ($r->"free-hdd-space"); :local mp 0; :if ($tm > 0) do={ :set mp ((($tm - $fm) * 100) / $tm) }; :local dp 0; :if ($th > 0) do={ :set dp ((($th - $fh) * 100) / $th) }; :put ("{\\"platform\\":\\"mikrotik\\",\\"cpuPercent\\":" . $c . ",\\"memoryPercent\\":" . $mp . ",\\"diskPercent\\":" . $dp . ",\\"uptime\\":\\"" . ($r->"uptime") . "\\"}")'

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

export function buildOpenWrtMetricsCommand (): string {
    return `sh -c ${quotePosix(openWrtMetricsScript)}`
}

export function buildMacOSMetricsCommand (): string {
    return `sh -c ${quotePosix(macOSMetricsScript)}`
}

export function buildFreeBSDMetricsCommand (): string {
    return `sh -c ${quotePosix(freeBSDMetricsScript)}`
}

export function buildESXiMetricsCommand (): string {
    return `sh -c ${quotePosix(esxiMetricsScript)}`
}

export function buildMikroTikMetricsCommand (): string {
    return mikroTikMetricsCommand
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
            const uptimeSeconds = typeof value.uptimeSeconds === 'number' && Number.isFinite(value.uptimeSeconds)
                ? value.uptimeSeconds
                : value.platform === 'mikrotik' && typeof value.uptime === 'string'
                    ? parseRouterOSUptime(value.uptime)
                    : null
            const numericFields = [value.cpuPercent, value.memoryPercent, value.diskPercent]
            if (!numericFields.every(field => typeof field === 'number' && Number.isFinite(field)) || uptimeSeconds === null) {
                continue
            }
            return {
                platform: value.platform,
                cpuPercent: clampPercent(value.cpuPercent),
                memoryPercent: clampPercent(value.memoryPercent),
                diskPercent: clampPercent(value.diskPercent),
                uptimeSeconds: Math.max(0, Math.floor(uptimeSeconds)),
            }
        } catch { }
    }
    return null
}
