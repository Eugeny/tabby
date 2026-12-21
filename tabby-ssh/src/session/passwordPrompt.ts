const ONE_TIME_CODE_PROMPT = /\bone[\s-]?time\b|\b[th]?otp\b|\bverification\b|\btoken\b|\bpasscode\b|\b2fa\b|\btwo[\s-]?factor\b|\bmfa\b|\bauthenticator\b/i

export function isPasswordPrompt (prompt: { prompt: string, echo?: boolean }): boolean {
    if (prompt.echo === true || !prompt.prompt.toLowerCase().includes('password')) {
        return false
    }
    // Ignore user@host parts so that a login or host name does not look like a one time code prompt
    return !ONE_TIME_CODE_PROMPT.test(prompt.prompt.replace(/\S*@\S*/g, ''))
}
