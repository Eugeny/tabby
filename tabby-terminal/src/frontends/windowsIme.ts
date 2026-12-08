const VK_NONAME = 252

export interface WindowsIMEKeyEventLike {
    readonly type: string
    readonly keyCode: number
    readonly isComposing: boolean
}

/**
 * Windows streaming/voice IMEs (e.g. Doubao) can synthesize a keydown event
 * with VK_NONAME (252) while an IME composition is active. xterm.js's
 * CompositionHelper.keydown only treats keyCode 20, 229, and modifier keys
 * (16/17/18) as composition-safe, so 252 falls through to
 * _finalizeComposition(false) and flushes preedit mid-composition.
 */
export function shouldIgnoreWindowsIMEKeyDown (
    isWindows: boolean,
    event: WindowsIMEKeyEventLike,
): boolean {
    return (
        isWindows
        && event.type === 'keydown'
        && event.keyCode === VK_NONAME
        && event.isComposing
    )
}
