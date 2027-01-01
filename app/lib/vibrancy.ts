export interface BlurWindow {
    setBlur?: (enabled: boolean) => void | Promise<void>
}

/**
 * Calls glasstron's async `setBlur` without leaving its promise unhandled.
 *
 * On Linux glasstron reads the window's `_MUTTER_HINTS` property over X11: on
 * Wayland the window has no X11 id (`Bad window`) and on Xorg the property is
 * not set (`Bad atom`), so the call rejects. Left unhandled, every launch and
 * settings save becomes an unhandledRejection that the Sentry integration
 * reports.
 */
export function applyWindowBlur (window: BlurWindow, enabled: boolean): void {
    try {
        Promise.resolve(window.setBlur?.(enabled)).catch(error => {
            console.error('Failed to set window blur', error)
        })
    } catch (error) {
        console.error('Failed to set window blur', error)
    }
}
