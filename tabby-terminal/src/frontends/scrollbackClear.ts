import type { Terminal } from '@xterm/xterm'

/**
 * Makes the viewport follow the output again after the program clears the
 * scrollback (ED3, `ESC[3J`).
 *
 * xterm.js trims the scrollback and moves the viewport to the top, but keeps
 * the "user has scrolled up" state. If the user had scrolled up, the viewport
 * then stays on the first line while new output arrives below it, which looks
 * like a frozen terminal until they type. Programs that clear their history
 * and write it again, such as oh-my-pi, run into this whenever the user has
 * scrolled up. xterm.js#6081 fixes it upstream; this does the same until
 * Tabby uses an xterm.js release with that fix.
 *
 * @param onCleared called when the scrollback of the normal buffer is cleared
 */
export function followOutputAfterScrollbackClear (xterm: Terminal, onCleared: () => void): void {
    const handler = (params: (number | number[])[]): boolean => {
        const buffer = xterm.buffer.active
        // Like xterm.js#6081: only if there is scrollback to clear, and only in
        // the normal buffer, whose scroll position the state belongs to
        if (params[0] === 3 && buffer.type === 'normal' && buffer.length > xterm.rows) {
            xterm['_core']._bufferService.isUserScrolling = false
            onCleared()
        }
        // xterm's own handler still does the erase
        return false
    }
    // ED and DECSED, which both clear the scrollback with 3
    xterm.parser.registerCsiHandler({ 'final': 'J' }, handler)
    xterm.parser.registerCsiHandler({ prefix: '?', 'final': 'J' }, handler)
}
