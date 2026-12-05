export function keepaliveIntervalSeconds (ms: number|undefined|null): number|undefined {
    if (!ms || ms < 0 || !Number.isFinite(ms)) {
        return undefined
    }
    return Math.max(1, Math.round(ms / 1000))
}
