import deepEqual from 'deep-equal'
import { BehaviorSubject, filter, firstValueFrom, fromEvent, takeUntil } from 'rxjs'
import { Injector } from '@angular/core'
import {
    ConfigService, getCSSFontFamily, getWindows10Build, HostAppService, HotkeysService, isWindowsBuild,
    Platform, PlatformService, TerminalColorScheme, ThemesService,
    WIN_BUILD_BUNDLED_CONPTY_SUPPORTED, WIN_BUILD_CONPTY_REFLOW_SUPPORTED,
} from 'tabby-core'
import { Frontend, SearchOptions, SearchState } from './frontend'
import { Terminal, ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { LigaturesAddon } from '@xterm/addon-ligatures'
import { ISearchOptions, SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { SerializeAddon } from '@xterm/addon-serialize'
import { ImageAddon } from '@xterm/addon-image'
import { BaseTerminalProfile } from '../api/interfaces'
import { getXtermBackgroundColor } from '../helpers'
import { generatePalette } from '../generatePalette'
import { disposeWebglAddon } from './webglAddon'
import {
    canReflowOnResize, computeMaxNoWrapCols, computeNoWrapCols, getLogicalCursorColumn,
    locateLogicalCursor, measureMaxLineWidth, measureWidestWrappedLine, nextGrownCols,
} from './lineWrap'
import './xterm.css'

const COLOR_NAMES = [
    'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
]

// Fcitx5 applies Chinese punctuation during the browser's default text-input
// processing. If xterm handles these keys on keydown, it calls preventDefault()
// before Fcitx5 can emit the converted keypress/input event.
const LINUX_IME_TEXT_KEY_CODES = new Set([
    'Backquote',
    'Backslash',
    'BracketLeft',
    'BracketRight',
    'Comma',
    'Period',
    'Quote',
    'Semicolon',
    'Slash',
])

function isIMETextKey (event: KeyboardEvent): boolean {
    if (event.ctrlKey || event.altKey || event.metaKey) {
        return false
    }
    return LINUX_IME_TEXT_KEY_CODES.has(event.code) || event.code === 'Space' && event.shiftKey
}

// How many times to recreate the WebGL renderer after a lost GPU context
// before giving up and letting xterm fall back to its DOM renderer.
const MAX_WEBGL_RECOVERY_ATTEMPTS = 3

// ScrollbarVisibility values used by xterm's internal scrollable element. xterm declares it
// as a const enum, so the numeric values (Auto = 1, Hidden = 2) are used here.
const SCROLLBAR_AUTO = 1
const SCROLLBAR_HIDDEN = 2

// No-wrap mode: how soon after output to check for wrapped lines, and how long output has to
// be idle before trimming the extra buffer width back to the actual content.
const NO_WRAP_CHECK_DELAY = 30
const NO_WRAP_IDLE_DELAY = 700

class FlowControl {
    private blocked = false
    private blocked$ = new BehaviorSubject<boolean>(false)
    private pendingCallbacks = 0
    private lowWatermark = 5
    private highWatermark = 10
    private bytesWritten = 0
    private bytesThreshold = 1024 * 128

    constructor (private xterm: Terminal) { }

    async write (data: string) {
        if (this.blocked) {
            await firstValueFrom(this.blocked$.pipe(filter(x => !x)))
        }
        this.bytesWritten += data.length
        if (this.bytesWritten > this.bytesThreshold) {
            this.pendingCallbacks++
            this.bytesWritten = 0
            if (!this.blocked && this.pendingCallbacks > this.highWatermark) {
                this.blocked = true
                this.blocked$.next(true)
            }
            this.xterm.write(data, () => {
                this.pendingCallbacks--
                if (this.blocked && this.pendingCallbacks < this.lowWatermark) {
                    this.blocked = false
                    this.blocked$.next(false)
                }
            })
        } else {
            this.xterm.write(data)
        }
    }
}

/** @hidden */
export class XTermFrontend extends Frontend {
    enableResizing = true
    xterm: Terminal
    protected xtermCore: any
    protected enableWebGL = false
    private element?: HTMLElement
    private configuredFontSize = 0
    private configuredLinePadding = 0
    private zoom = 0
    private resizeHandler: () => void
    private configuredTheme: ITheme = {}
    private copyOnSelect = false
    private preventNextOnSelectionChangeEvent = false
    private search = new SearchAddon()
    private searchState: SearchState = { resultCount: 0 }
    private fitAddon = new FitAddon()
    private serializeAddon = new SerializeAddon()
    private ligaturesAddon?: LigaturesAddon
    private webGLAddon?: WebglAddon
    private opened = false
    private resizeObserver?: any
    private hostEventHandlers?: {
        wheel: (event: WheelEvent) => void
        dragOver: (event: Event) => void
        drop: (event: Event) => void
        mousedown: (event: Event) => void
        mouseup: (event: Event) => void
        rightButtonCapture: (event: Event) => void
        mousewheel: (event: Event) => void
        contextmenu: (event: Event) => void
    }

    private resizeTimeout?: ReturnType<typeof setTimeout>
    private resizeAnimationFrame?: number
    private resizePending = false
    private disposed = false
    private flowControl: FlowControl
    private pinnedToBottom = true
    private pendingRendererRecovery = false
    private rendererRecoveryAttempts = 0

    // No-wrap mode state. The xterm buffer is made wider than the viewport and shifted
    // horizontally through xterm's own scrollbar widget (see lineWrap.ts).
    private noWrapApplied: boolean
    private viewportCols = 0
    private horizontalOffset = 0
    private horizontalScrollbarEnabled = false
    private horizontalScrollDisposable?: { dispose: () => void }
    private horizontalFollow = true
    private dataIsUserInput = false
    private noWrapCheckTimer?: ReturnType<typeof setTimeout>
    private noWrapIdleTimer?: ReturnType<typeof setTimeout>
    private bufferModeTimer?: ReturnType<typeof setTimeout>
    private altBufferActive = false
    private savedNormalCursorColumn?: number
    private pendingNormalCursorColumn?: number

    private configService: ConfigService
    private hotkeysService: HotkeysService
    private platformService: PlatformService
    private hostApp: HostAppService
    private themes: ThemesService

    private isAttachActive (): boolean {
        return !this.disposed && this.opened
    }

    constructor (injector: Injector) {
        super(injector)
        this.configService = injector.get(ConfigService)
        this.hotkeysService = injector.get(HotkeysService)
        this.platformService = injector.get(PlatformService)
        this.hostApp = injector.get(HostAppService)
        this.themes = injector.get(ThemesService)

        this.noWrapApplied = this.isNoWrapEnabled()
        this.xterm = new Terminal({
            allowTransparency: true,
            allowProposedApi: true,
            overviewRuler: { width: 8 },
            // Needed in no-wrap mode so xterm reflows the line under the cursor as well
            // (otherwise widening the buffer would leave that line wrapped).
            reflowCursorLine: this.noWrapApplied,
            windowsPty: process.platform === 'win32' ? {
                backend: this.configService.store.terminal.useConPTY ? 'conpty' : 'winpty',
                buildNumber: this.configService.store.terminal.useConPTY && isWindowsBuild(WIN_BUILD_BUNDLED_CONPTY_SUPPORTED)
                    ? WIN_BUILD_CONPTY_REFLOW_SUPPORTED
                    : getWindows10Build(),
            } : undefined,
        })
        this.flowControl = new FlowControl(this.xterm)
        this.xtermCore = this.xterm['_core']

        // xterm.js#6054 does this in _keyDown itself. Keep the workaround at
        // that boundary so Shift cannot overwrite a previous keydown's state.
        const oldKeyDown = this.xtermCore._keyDown.bind(this.xtermCore)
        this.xtermCore._keyDown = (event: KeyboardEvent) => {
            if (this.hostApp.platform !== Platform.Windows || event.key !== 'Shift' && event.keyCode !== 16) {
                return oldKeyDown(event)
            }

            // Sogou can commit preedit text when Shift switches to English.
            // Preserve the existing value so Shift itself does not arm
            // xterm's input fallback guard.
            const keyDownSeen = this.xtermCore._keyDownSeen
            const result = oldKeyDown(event)
            this.xtermCore._keyDownSeen = keyDownSeen
            return result
        }

        // xterm reports user keystrokes and automatic replies to terminal queries through the
        // same onData event; onUserInput fires (right before onData) only for the former.
        this.xtermCore.coreService.onUserInput(() => {
            this.dataIsUserInput = true
        })
        this.xterm.onBinary(data => {
            this.dataIsUserInput = true
            this.input.next(Buffer.from(data, 'binary'))
            this.dataIsUserInput = false
        })
        this.xterm.onData(data => {
            const userInput = this.dataIsUserInput
            this.input.next(Buffer.from(data, 'utf-8'))
            this.dataIsUserInput = false
            if (userInput) {
                // Typing always brings the cursor back into view, even if the user had
                // scrolled horizontally away from it.
                this.revealCursorHorizontally(true)
                this.ensureNoWrapRoomForCursor()
            }
        })
        this.xterm.onCursorMove(() => {
            this.revealCursorHorizontally()
        })
        this.xterm.onResize(({ cols, rows }) => {
            this.resize.next({ rows, columns: cols })
        })
        this.xterm.onTitleChange(title => {
            this.title.next(title)
        })
        this.xterm.onSelectionChange(() => {
            if (this.getSelection()) {
                if (this.copyOnSelect && !this.preventNextOnSelectionChangeEvent) {
                    this.copySelection()
                }
                this.preventNextOnSelectionChangeEvent = false
            }
        })
        this.xterm.onBell(() => {
            this.bell.next()
        })

        this.xterm.loadAddon(this.fitAddon)
        this.xterm.loadAddon(this.serializeAddon)
        this.xterm.loadAddon(new Unicode11Addon())
        this.xterm.unicode.activeVersion = '11'

        if (this.configService.store.terminal.sixel) {
            this.xterm.loadAddon(new ImageAddon())
        }

        const keyboardEventHandler = (name: string, event: KeyboardEvent) => {
            if (this.isAlternateScreenActive()) {
                let modifiers = 0
                modifiers += event.ctrlKey ? 1 : 0
                modifiers += event.altKey ? 1 : 0
                modifiers += event.shiftKey ? 1 : 0
                modifiers += event.metaKey ? 1 : 0
                if (event.key.startsWith('Arrow') && modifiers === 1) {
                    return true
                }
            }

            // Ctrl-/
            if (event.type === 'keydown' && event.key === '/' && event.ctrlKey) {
                this.input.next(Buffer.from('\u001f', 'binary'))
                return false
            }

            // Ctrl-@
            if (event.type === 'keydown' && event.key === '@' && event.ctrlKey) {
                this.input.next(Buffer.from('\u0000', 'binary'))
                return false
            }

            this.hotkeysService.pushKeyEvent(name, event)

            let ret = true
            if (this.hotkeysService.matchActiveHotkey(true) !== null) {
                event.stopPropagation()
                event.preventDefault()
                ret = false
            }
            return ret
        }

        this.xterm.attachCustomKeyEventHandler((event: KeyboardEvent) => {
            if (this.hostApp.platform !== Platform.Web) {
                if (
                    event.getModifierState('Meta') && event.key.toLowerCase() === 'v' ||
                    event.key === 'Insert' && event.shiftKey
                ) {
                    event.preventDefault()
                    return false
                }
            }
            if (event.getModifierState('Meta') && event.key.startsWith('Arrow')) {
                return false
            }

            // xterm calls this handler for keypress and keyup too, so pass the real
            // event type - labelling them all as keydown makes the hotkey service
            // match the same keystroke several times.
            const handled = keyboardEventHandler(event.type, event)
            if (!handled) {
                // a hotkey claimed the event and already cancelled it
                return false
            }

            // xterm 6 sends Alt+Left/Right as ESC[1;3D/C, which shells don't bind by default.
            // Keep xterm 5's word-jump sequences.
            if (
                event.type === 'keydown' && event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey &&
                (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
            ) {
                const left = event.key === 'ArrowLeft'
                const seq = this.hostApp.platform === Platform.macOS ? left ? '\x1bb' : '\x1bf' : left ? '\x1b[1;5D' : '\x1b[1;5C'
                this.input.next(Buffer.from(seq, 'binary'))
                return false
            }

            if (event.type === 'keydown' && this.hostApp.platform === Platform.Linux && isIMETextKey(event)) {
                // Returning false keeps xterm from sending/cancelling keydown.
                // The resulting keypress/input event contains either the IME
                // commit string or the original character when IME is inactive.
                return false
            }

            return handled
        })

        this.xtermCore._scrollToBottom = this.xtermCore.scrollToBottom.bind(this.xtermCore)
        this.xtermCore.scrollToBottom = () => null

        // NOTE: xterm.onScroll only fires for content-driven scroll (new lines),
        // NOT for user wheel/keyboard scroll (xterm.js #3864, #3201). During
        // fast output, viewportY transiently equals baseY during xterm's
        // internal processing, so onScroll would falsely re-pin. We do NOT
        // use onScroll for pin state. Re-pinning happens only via:
        //   - wheel/keyboard event listeners (below)
        //   - explicit scrollToBottom() calls

        const doResize = () => {
            try {
                if (this.xterm.element && getComputedStyle(this.xterm.element).getPropertyValue('height') !== 'auto') {
                    const savedPinned = this.pinnedToBottom
                    const savedViewportY = this.xterm.buffer.active.viewportY

                    this.fit()
                    // xterm only re-syncs the scroll area when cols/rows change, not cell size
                    this.xtermCore._viewport?.queueSync()

                    if (savedPinned) {
                        this.xtermCore._scrollToBottom()
                    } else {
                        // Restore the previous scroll position after fit
                        const maxScroll = this.xterm.buffer.active.baseY
                        const targetY = Math.min(savedViewportY, maxScroll)
                        this.xterm.scrollToLine(targetY)
                    }

                    // fitAddon.fit() resizes the renderer's drawing buffer,
                    // which blanks it synchronously, but xterm only repaints on
                    // the next animation frame — leaving one blank frame that
                    // reads as flicker during a window drag. Force the repaint
                    // now (after scrolling settles) to close that gap.
                    this.xtermCore._renderService?._renderRows(0, this.xterm.rows - 1)
                }
            } catch (e) {
                // tends to throw when element wasn't shown yet
                console.warn('Could not resize xterm', e)
            }
        }

        // Rate-limit reflows during a window drag. The window 'resize' event and
        // the ResizeObserver fire many times per frame; each reflow resizes the
        // renderer's drawing buffer and re-uploads the glyph atlas texture. At
        // full frame rate a fast drag issues reflows faster than the GPU can
        // finish one, so frames composite with the text not yet repainted —
        // visible as a flicker that only shows up when dragging quickly (slow
        // drags leave enough time between reflows). Capping the reflow rate and
        // always running a trailing fit keeps the final size correct without
        // outrunning the renderer. Tune RESIZE_MIN_INTERVAL if needed.
        const RESIZE_MIN_INTERVAL = 32
        let lastResize = 0
        const runResize = () => {
            this.resizeAnimationFrame = undefined
            this.resizePending = false
            if (!this.isAttachActive()) {
                return
            }
            lastResize = Date.now()
            doResize()
        }
        this.resizeHandler = () => {
            if (this.resizePending) {
                return
            }
            this.resizePending = true
            const wait = Math.max(0, RESIZE_MIN_INTERVAL - (Date.now() - lastResize))
            if (wait > 0) {
                this.resizeTimeout = setTimeout(() => {
                    this.resizeTimeout = undefined
                    this.resizeAnimationFrame = requestAnimationFrame(runResize)
                }, wait)
            } else {
                this.resizeAnimationFrame = requestAnimationFrame(runResize)
            }
        }

        const oldKeyUp = this.xtermCore._keyUp.bind(this.xtermCore)
        this.xtermCore._keyUp = (e: KeyboardEvent) => {
            this.xtermCore.updateCursorStyle(e)
            if (keyboardEventHandler('keyup', e)) {
                oldKeyUp(e)
            }
        }

        this.xterm.buffer.onBufferChange(() => {
            const altBufferActive = this.xterm.buffer.active.type === 'alternate'
            this.alternateScreenActive.next(altBufferActive)
            this.onBufferModeChanged(altBufferActive)
        })

        this.configService.changed$.pipe(takeUntil(this.destroyed$)).subscribe(() => {
            this.applyWrapMode()
        })
    }

    override lastInputWasUserInput (): boolean {
        return this.dataIsUserInput
    }

    private isNoWrapEnabled (): boolean {
        return this.configService.store.terminal.wrapLines === false
    }

    /**
     * No-wrap layout applies to the normal buffer; full-screen (alternate screen) apps use the
     * window width. When xterm cannot reflow, narrowing would truncate long lines in the normal
     * buffer, so the wide buffer and horizontal scrolling stay active on the alt screen too.
     */
    private isNoWrapActive (): boolean {
        if (!this.isNoWrapEnabled()) {
            return false
        }
        return !this.isAlternateScreenActive() || !canReflowOnResize(this.xtermCore.options)
    }

    private isAtBottom (): boolean {
        const buffer = this.xterm.buffer.active
        return buffer.viewportY >= buffer.baseY - 1
    }

    private updatePinnedState (): void {
        this.pinnedToBottom = this.isAtBottom()
    }

    async attach (host: HTMLElement, profile: BaseTerminalProfile): Promise<void> {
        if (this.disposed) {
            return
        }
        this.element = host

        this.xterm.open(host)
        this.opened = true

        // xterm's scrollbar widget handles the horizontal axis too; listen to it so the
        // screen can be shifted in no-wrap mode.
        const scrollable = this.getScrollableElement()
        if (scrollable?.onScroll && !this.horizontalScrollDisposable) {
            this.horizontalScrollDisposable = scrollable.onScroll((e: any) => this.handleViewportScroll(e))
        }

        // Work around font loading bugs
        await new Promise(resolve => setTimeout(resolve, this.hostApp.platform === Platform.Web ? 1000 : 0))
        if (!this.isAttachActive()) {
            return
        }

        // Just configure the colors to avoid a flash
        this.configureColors(profile.terminalColorScheme)

        if (this.enableWebGL) {
            this.attachWebGLAddon()
            this.platformService.displayMetricsChanged$.pipe(
                takeUntil(this.destroyed$),
            ).subscribe(() => {
                this.webGLAddon?.clearTextureAtlas()
            })
        }

        // Allow an animation frame
        await new Promise(r => setTimeout(r, 100))
        if (!this.isAttachActive()) {
            return
        }

        this.ready.next()
        this.ready.complete()

        this.xterm.loadAddon(this.search)

        this.search.onDidChangeResults(state => {
            this.searchState = state
        })

        window.addEventListener('resize', this.resizeHandler)

        // The GPU context is often dropped while the app is in the background;
        // retry recovery once the window is focused again and WebGL is usable.
        fromEvent(window, 'focus').pipe(
            takeUntil(this.destroyed$),
        ).subscribe(() => this.recoverRenderer())

        this.resizeHandler()

        // Allow an animation frame
        await new Promise(r => setTimeout(r, 0))
        if (!this.isAttachActive()) {
            return
        }

        // User-initiated scroll detection: only wheel and keyboard events
        // should unpin. xterm.onScroll is content-driven only and must never
        // unpin (see constructor comment). Use capture phase — xterm.js
        // handles wheel/key events on its internal viewport element and may
        // stop propagation, so bubbling listeners on host would never fire.
        const wheelHandler = (event: WheelEvent) => {
            // Immediately unpin on scroll-up so that writes arriving before
            // the next animation frame don't yank the viewport back down.
            if (event.deltaY < 0) {
                this.pinnedToBottom = false
            }
            requestAnimationFrame(() => this.updatePinnedState())
        }


        this.hotkeysService.hotkey$
            .pipe(
                takeUntil(this.destroyed$),
                filter(hk => [
                    'scroll-up',
                    'scroll-down',
                    'scroll-page-up',
                    'scroll-page-down',
                    'scroll-to-top',
                    'scroll-to-bottom',
                ].includes(hk)),
            ).subscribe(hk => {
                if ([
                    'scroll-up',
                    'scroll-page-up',
                    'scroll-to-top',
                ].includes(hk)) {
                    this.pinnedToBottom = false
                }

                requestAnimationFrame(() => this.updatePinnedState())
            })

        this.hostEventHandlers = {
            wheel: wheelHandler,
            dragOver: event => this.dragOver.next(event as DragEvent),
            drop: event => this.drop.next(event as DragEvent),
            mousedown: event => this.mouseEvent.next(event as MouseEvent),
            mouseup: event => this.mouseEvent.next(event as MouseEvent),
            rightButtonCapture: event => {
                // Tabby handles right-click itself (menu/paste/copy), so don't let
                // xterm also report it to apps with mouse tracking enabled - some of
                // them paste on right-click, doubling the paste.
                // With right-click turned off, the click is the app's instead.
                const e = event as MouseEvent
                const rightClick = e.button === 2 || e.button === 0 && e.ctrlKey
                if (rightClick && this.isMouseTrackingActive() && this.configService.store.terminal.rightClick !== 'off') {
                    // "immediate" also skips our own bubble listener when the host itself is the target
                    event.stopImmediatePropagation()
                    this.mouseEvent.next(e)
                }
            },
            mousewheel: event => this.mouseEvent.next(event as MouseEvent),
            contextmenu: event => {
                event.preventDefault()
                event.stopPropagation()
            },
        }

        host.addEventListener('wheel', this.hostEventHandlers.wheel, { capture: true, passive: true })
        host.addEventListener('dragOver', this.hostEventHandlers.dragOver)
        host.addEventListener('drop', this.hostEventHandlers.drop)
        host.addEventListener('mousedown', this.hostEventHandlers.mousedown)
        host.addEventListener('mouseup', this.hostEventHandlers.mouseup)
        host.addEventListener('mousedown', this.hostEventHandlers.rightButtonCapture, true)
        host.addEventListener('mouseup', this.hostEventHandlers.rightButtonCapture, true)
        host.addEventListener('mousewheel', this.hostEventHandlers.mousewheel)
        host.addEventListener('contextmenu', this.hostEventHandlers.contextmenu)

        this.resizeObserver = new window['ResizeObserver'](() => this.resizeHandler())
        this.resizeObserver.observe(host)
    }

    detach (_host: HTMLElement): void {
        const host = this.element
        window.removeEventListener('resize', this.resizeHandler)
        if (this.resizeTimeout !== undefined) {
            clearTimeout(this.resizeTimeout)
            this.resizeTimeout = undefined
        }
        if (this.resizeAnimationFrame !== undefined) {
            cancelAnimationFrame(this.resizeAnimationFrame)
            this.resizeAnimationFrame = undefined
        }
        this.resizePending = false
        if (host && this.hostEventHandlers) {
            host.removeEventListener('wheel', this.hostEventHandlers.wheel, true)
            host.removeEventListener('dragOver', this.hostEventHandlers.dragOver)
            host.removeEventListener('drop', this.hostEventHandlers.drop)
            host.removeEventListener('mousedown', this.hostEventHandlers.mousedown)
            host.removeEventListener('mouseup', this.hostEventHandlers.mouseup)
            host.removeEventListener('mousedown', this.hostEventHandlers.rightButtonCapture, true)
            host.removeEventListener('mouseup', this.hostEventHandlers.rightButtonCapture, true)
            host.removeEventListener('mousewheel', this.hostEventHandlers.mousewheel)
            host.removeEventListener('contextmenu', this.hostEventHandlers.contextmenu)
            this.hostEventHandlers = undefined
        }
        this.resizeObserver?.disconnect()
        this.resizeObserver = undefined
        if (this.noWrapCheckTimer !== undefined) {
            clearTimeout(this.noWrapCheckTimer)
            this.noWrapCheckTimer = undefined
        }
        if (this.noWrapIdleTimer !== undefined) {
            clearTimeout(this.noWrapIdleTimer)
            this.noWrapIdleTimer = undefined
        }
        if (this.bufferModeTimer !== undefined) {
            clearTimeout(this.bufferModeTimer)
            this.bufferModeTimer = undefined
        }
        this.horizontalScrollDisposable?.dispose()
        this.horizontalScrollDisposable = undefined
        this.horizontalScrollbarEnabled = false
        this.opened = false
        this.element = undefined
    }

    destroy (): void {
        if (this.disposed) {
            return
        }
        this.disposed = true
        if (this.element) {
            this.detach(this.element)
        }
        super.destroy()
        disposeWebglAddon(this.webGLAddon)
        this.xterm.dispose()
    }

    getSelection (): string {
        return this.xterm.getSelection()
    }

    copySelection (): void {
        const text = this.getSelection()
        if (!text.trim().length) {
            return
        }
        if (text.length < 1024 * 32 && this.configService.store.terminal.copyAsHTML) {
            this.platformService.setClipboard({
                text: this.getSelection(),
                html: this.getSelectionAsHTML(),
            })
        } else {
            this.platformService.setClipboard({
                text: this.getSelection(),
            })
        }
    }

    selectAll (): void {
        this.xterm.selectAll()
    }

    clearSelection (): void {
        this.xterm.clearSelection()
    }

    focus (): void {
        setTimeout(() => {
            // Don't steal focus from modal dialogs (e.g. the SSH password prompt)
            // or the tab's own overlay inputs - the deferred focus from a window
            // focus event would otherwise land right after the user clicks into one
            const active = document.activeElement
            const tabHost = this.element?.parentElement
            if (
                active instanceof HTMLElement
                && active !== this.xterm.textarea
                && active.matches('input, textarea, select')
                && ((tabHost?.contains(active) ?? false) || active.closest('ngb-modal-window') !== null)
            ) {
                return
            }
            this.xterm.focus()
        })
    }

    async write (data: string): Promise<void> {
        // Capture pinned state before the write — the async write yields
        // to the event loop, and RAF callbacks (e.g. from wheel events)
        // could change pinnedToBottom mid-write.
        const wasPinned = this.pinnedToBottom
        const savedViewportY = this.xterm.buffer.active.viewportY
        await this.flowControl.write(data)
        if (wasPinned) {
            this.xtermCore._scrollToBottom()
        } else {
            // Restore scroll position — xterm internally disturbs viewportY
            // during fast output, and the patched-out scrollToBottom no-op
            // prevents xterm from correcting it.
            const maxScroll = this.xterm.buffer.active.baseY
            const targetY = Math.min(savedViewportY, maxScroll)
            if (this.xterm.buffer.active.viewportY !== targetY) {
                this.xterm.scrollToLine(targetY)
            }
        }
        this.scheduleNoWrapCheck()
    }

    clear (): void {
        this.xterm.clear()
        this.scheduleNoWrapCheck(0)
    }

    resetTerminalModes (): void {
        // Disable mouse tracking modes (normal, button-event, any-event)
        // and SGR extended mouse mode to prevent stale mouse tracking
        // from leaking escape sequences as text after session reconnection
        this.xterm.write('\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l')
        // Disable bracketed paste mode
        this.xterm.write('\x1b[?2004l')
        // Re-enable the cursor (DECTCEM). The old session may have died while an
        // application had hidden it with ?25l; the reused xterm keeps that state
        // and the new shell does not necessarily emit ?25h, leaving no cursor
        // after a reconnect (#11307).
        this.xterm.write('\x1b[?25h')
    }

    visualBell (): void {
        if (this.element) {
            this.element.style.animation = 'none'
            // Force a synchronous reflow so the browser registers the cleared
            // animation before it is reassigned. Without this, repeated bells
            // arriving while a shake is still playing coalesce into a single
            // frame and the animation fails to restart (#11303).
            void this.element.offsetWidth
            this.element.style.animation = 'terminalShakeFrames 0.3s ease'
        }
    }

    scrollToTop (): void {
        this.pinnedToBottom = false
        this.xterm.scrollToTop()
    }

    scrollPages (pages: number): void {
        this.xterm.scrollPages(pages)
        this.updatePinnedState()
    }

    scrollLines (amount: number): void {
        this.xterm.scrollLines(amount)
        this.updatePinnedState()
    }

    scrollToBottom (): void {
        this.pinnedToBottom = true
        this.xtermCore._scrollToBottom()
    }

    private configureColors (scheme: TerminalColorScheme | null): void {
        const appColorScheme = this.themes._getActiveColorScheme()

        scheme = scheme ?? appColorScheme

        const theme: ITheme = {
            foreground: scheme.foreground,
            selectionBackground: scheme.selection ?? '#88888888',
            selectionForeground: scheme.selectionForeground ?? undefined,
            background: getXtermBackgroundColor(this.configService, this.themes, scheme),
            cursor: scheme.cursor,
            cursorAccent: scheme.cursorAccent,
            overviewRulerBorder: '#00000000',
        }

        for (let i = 0; i < COLOR_NAMES.length; i++) {
            theme[COLOR_NAMES[i]] = scheme.colors[i]
        }

        if (this.configService.store.terminal.paletteGenerate) {
            theme.extendedAnsi = generatePalette(
                scheme.colors,
                scheme.background,
                scheme.foreground,
                this.configService.store.terminal.paletteHarmonious,
            )
        }

        if (!deepEqual(this.configuredTheme, theme)) {
            this.xterm.options.theme = theme
            this.configuredTheme = theme
        }
    }

    configure (profile: BaseTerminalProfile): void {
        const config = this.configService.store

        this.applyWrapMode()

        setImmediate(() => {
            if (this.xterm.cols && this.xterm.rows && this.xtermCore.charMeasure) {
                if (this.xtermCore.charMeasure) {
                    this.xtermCore.charMeasure.measure(this.xtermCore.options)
                }
                if (this.xtermCore.renderer) {
                    this.xtermCore.renderer._updateDimensions()
                }
                this.resizeHandler()
            }
        })

        this.xtermCore.browser = {
            ...this.xtermCore.browser,
            isWindows: this.hostApp.platform === Platform.Windows,
            isLinux: this.hostApp.platform === Platform.Linux,
            isMac: this.hostApp.platform === Platform.macOS,
        }

        this.xterm.options.fontFamily = getCSSFontFamily(config)
        this.xterm.options.cursorStyle = {
            beam: 'bar',
        }[config.terminal.cursor] || config.terminal.cursor
        this.xterm.options.cursorBlink = config.terminal.cursorBlink
        this.xterm.options.macOptionIsMeta = config.terminal.altIsMeta
        if (this.hostApp.platform === Platform.macOS) {
            this.xterm.options.rightClickSelectsWord = config.terminal.rightClickSelectsWord
        }
        this.xterm.options.scrollback = config.terminal.scrollbackLines
        this.xterm.options.wordSeparator = config.terminal.wordSeparator
        this.xterm.options.drawBoldTextInBrightColors = config.terminal.drawBoldTextInBrightColors
        this.xterm.options.fontWeight = config.terminal.fontWeight
        this.xterm.options.fontWeightBold = config.terminal.fontWeightBold
        this.xterm.options.minimumContrastRatio = config.terminal.minimumContrastRatio
        this.configuredFontSize = config.terminal.fontSize
        this.configuredLinePadding = config.terminal.linePadding
        this.setFontSize()

        this.copyOnSelect = config.terminal.copyOnSelect

        this.configureColors(profile.terminalColorScheme)

        if (this.opened && config.terminal.ligatures && !this.ligaturesAddon && this.hostApp.platform !== Platform.Web) {
            this.ligaturesAddon = new LigaturesAddon()
            this.xterm.loadAddon(this.ligaturesAddon)
        }
    }

    // --- Unwrapped (no line wrap) mode -----------------------------------------------------

    private getScrollableElement (): any {
        return this.xtermCore?._viewport?._scrollableElement
    }

    private getContentWidth (): number {
        // Derived from cols and cell width rather than the renderer's canvas dimensions:
        // while the tab is hidden xterm pauses rendering and resizes the canvas lazily, so
        // its dimensions still describe the previous column count.
        const cellWidth = this.xtermCore?._renderService?.dimensions?.css?.cell?.width ?? 0
        if (cellWidth) {
            return Math.round(this.xterm.cols * cellWidth)
        }
        return this.xtermCore?.screenElement?.offsetWidth ?? 0
    }

    private getMaxNoWrapCols (): number {
        const cellWidth = this.xtermCore?._renderService?.dimensions?.css?.cell?.width ?? 0
        return computeMaxNoWrapCols(cellWidth, window.devicePixelRatio || 1)
    }

    /**
     * Re-applies the wrap setting after it changed in the config. When no-wrap is turned off,
     * `noWrapApplied` and reflowCursorLine stay set until fit() has shrunk the buffer, so xterm
     * rewraps the cursor line (instead of skipping and truncating it) and the cursor column can
     * be restored; fit() clears them once the normal layout is in place.
     */
    private applyWrapMode (): void {
        const noWrap = this.isNoWrapEnabled()
        if (noWrap === this.noWrapApplied) {
            return
        }
        this.xterm.options.reflowCursorLine = true
        if (noWrap) {
            this.noWrapApplied = true
        } else {
            this.horizontalOffset = 0
            this.pendingNormalCursorColumn = undefined
        }
        if (this.opened && !this.disposed) {
            this.fit()
            this.scheduleNoWrapCheck(0)
        } else if (!noWrap) {
            this.finishNoWrapDisable()
        }
    }

    private finishNoWrapDisable (): void {
        this.noWrapApplied = false
        this.xterm.options.reflowCursorLine = false
    }

    /**
     * Fits the terminal to its container. In no-wrap mode the row count and the minimum column
     * count come from the viewport, while the actual columns may be wider to fit long lines.
     */
    private fit (): void {
        if (!this.opened || this.disposed) {
            return
        }
        const proposed = this.fitAddon.proposeDimensions()
        if (!proposed || isNaN(proposed.cols) || isNaN(proposed.rows)) {
            return
        }
        const viewportCols = Math.max(2, proposed.cols)
        const rows = Math.max(1, proposed.rows)
        this.viewportCols = viewportCols

        let targetCols = viewportCols
        if (this.isNoWrapActive()) {
            const buffer = this.xtermCore._bufferService.buffer
            targetCols = computeNoWrapCols({
                viewportCols,
                currentCols: this.xterm.cols,
                neededCols: measureMaxLineWidth(buffer.lines),
                maxCols: this.getMaxNoWrapCols(),
                reflow: canReflowOnResize(this.xtermCore.options),
            })
        }

        if (this.xterm.cols !== targetCols || this.xterm.rows !== rows) {
            this.resizeTerminal(targetCols, rows)
        } else {
            this.syncHorizontalScrollbar()
        }
        if (!this.isNoWrapEnabled() && this.noWrapApplied) {
            this.finishNoWrapDisable()
        }
    }

    /**
     * Resizes xterm and, in no-wrap mode, keeps the cursor on the same logical character when
     * the column count changes: xterm's reflow moves the cursor to the merged or rewrapped row
     * but leaves its column untouched, which would make subsequent output overwrite the line.
     */
    private resizeTerminal (cols: number, rows: number): void {
        const oldCols = this.xterm.cols
        const noWrapLayout = this.noWrapApplied || this.isNoWrapEnabled()
        let logicalCursorColumn: number | undefined = undefined
        if (noWrapLayout && cols !== oldCols) {
            if (!this.xterm.options.reflowCursorLine) {
                this.xterm.options.reflowCursorLine = true
            }
            const buffer = this.xtermCore._bufferService.buffer
            logicalCursorColumn = this.pendingNormalCursorColumn
                ?? getLogicalCursorColumn(buffer.lines, buffer.ybase + buffer.y, buffer.x)
        }

        const wasPinned = this.pinnedToBottom
        const savedViewportY = this.xterm.buffer.active.viewportY

        this.xtermCore._renderService?.clear()
        this.xterm.resize(cols, rows)

        if (logicalCursorColumn !== undefined) {
            this.restoreLogicalCursor(logicalCursorColumn, cols)
        }

        if (wasPinned) {
            this.xtermCore._scrollToBottom()
        } else {
            const maxScroll = this.xterm.buffer.active.baseY
            const targetY = Math.min(savedViewportY, maxScroll)
            if (this.xterm.buffer.active.viewportY !== targetY) {
                this.xterm.scrollToLine(targetY)
            }
        }

        this.syncHorizontalScrollbar()
        this.xterm.refresh(0, this.xterm.rows - 1)
    }

    private restoreLogicalCursor (logicalColumn: number, cols: number): void {
        const buffer = this.xtermCore._bufferService.buffer
        const located = locateLogicalCursor(buffer.lines, buffer.ybase + buffer.y, logicalColumn, cols)
        const row = located.row - buffer.ybase
        if (row < 0 || row >= this.xterm.rows) {
            return
        }
        buffer.y = row
        buffer.x = located.column
        this.xtermCore._onCursorMove?.fire()
    }

    private scheduleNoWrapCheck (delay = NO_WRAP_CHECK_DELAY): void {
        if (this.disposed || !this.opened || !this.isNoWrapEnabled()) {
            return
        }
        if (this.noWrapCheckTimer === undefined) {
            this.noWrapCheckTimer = setTimeout(() => {
                this.noWrapCheckTimer = undefined
                this.checkNoWrapWidth()
            }, delay)
        }
        // Restarted on every write so it only fires once output has settled.
        if (this.noWrapIdleTimer !== undefined) {
            clearTimeout(this.noWrapIdleTimer)
        }
        this.noWrapIdleTimer = setTimeout(() => {
            this.noWrapIdleTimer = undefined
            this.trimNoWrapWidth()
        }, NO_WRAP_IDLE_DELAY)
    }

    /** Grows the buffer when output has wrapped past the current column count. */
    private checkNoWrapWidth (): void {
        if (this.disposed || !this.opened || !this.isNoWrapActive()) {
            return
        }
        const lines = this.xtermCore._bufferService.buffer.lines
        const currentCols = this.xterm.cols
        const widestWrapped = measureWidestWrappedLine(lines)

        if (widestWrapped > currentCols) {
            const targetCols = nextGrownCols(widestWrapped, currentCols, this.viewportCols, this.getMaxNoWrapCols())
            if (targetCols > currentCols) {
                this.resizeTerminal(targetCols, this.xterm.rows)
                // Keep the cursor in view after unwrapping unless the user scrolled away.
                this.revealCursorHorizontally()
                // Output may have kept arriving while the resize was being applied.
                this.scheduleNoWrapCheck()
            }
        }
    }

    /**
     * Once output settles, trims the buffer back to the viewport width when everything fits,
     * or to the widest line (+1 cell) so the horizontal scrollbar does not span empty space
     * left over from geometric growth. Lines already fit the target, so this never rewraps.
     */
    private trimNoWrapWidth (): void {
        if (this.disposed || !this.opened || !this.isNoWrapActive()) {
            return
        }
        const lines = this.xtermCore._bufferService.buffer.lines
        const currentCols = this.xterm.cols
        const targetCols = computeNoWrapCols({
            viewportCols: this.viewportCols,
            currentCols,
            neededCols: measureMaxLineWidth(lines),
            maxCols: this.getMaxNoWrapCols(),
            reflow: canReflowOnResize(this.xtermCore.options),
        })
        if (targetCols < currentCols) {
            this.resizeTerminal(targetCols, this.xterm.rows)
        }
    }

    /**
     * Widens the buffer shortly before typed input reaches the right edge. xterm itself only
     * wraps when output is written past the last column, but shells (and ConPTY in particular)
     * redraw the input line with explicit cursor moves, which leaves no wrapped-row markers to
     * detect; growing ahead of the cursor keeps the line unwrapped in the first place.
     */
    private ensureNoWrapRoomForCursor (): void {
        if (!this.isNoWrapActive()) {
            return
        }
        const cols = this.xterm.cols
        const margin = Math.min(8, Math.max(1, Math.floor(cols * 0.1)))
        if (this.xterm.buffer.active.cursorX < cols - margin) {
            return
        }
        const targetCols = nextGrownCols(cols + 1, cols, this.viewportCols, this.getMaxNoWrapCols())
        if (targetCols > cols) {
            this.resizeTerminal(targetCols, this.xterm.rows)
            this.revealCursorHorizontally(true)
        }
    }

    /** Handles an alternate-screen switch: full-screen apps keep using the viewport width. */
    private onBufferModeChanged (altBufferActive: boolean): void {
        if (altBufferActive === this.altBufferActive) {
            return
        }
        this.altBufferActive = altBufferActive
        if (this.bufferModeTimer !== undefined) {
            return
        }
        this.bufferModeTimer = setTimeout(() => {
            this.bufferModeTimer = undefined
            this.applyBufferMode()
        }, 0)
    }

    private applyBufferMode (): void {
        if (this.disposed || !this.opened || !this.isNoWrapEnabled()) {
            return
        }
        const reflow = canReflowOnResize(this.xtermCore.options)
        if (this.isAlternateScreenActive()) {
            if (reflow) {
                // Resizing while the alt screen is active also reflows the normal buffer, which
                // loses the normal cursor's column; remember it so it can be restored on return.
                const normal = this.xtermCore._bufferService.buffers.normal
                this.savedNormalCursorColumn = normal.lines.length
                    ? getLogicalCursorColumn(normal.lines, normal.ybase + normal.y, normal.x)
                    : undefined
                this.fit()
            }
        } else {
            this.pendingNormalCursorColumn = this.savedNormalCursorColumn
            this.savedNormalCursorColumn = undefined
            this.fit()
            this.pendingNormalCursorColumn = undefined
        }
        this.scheduleNoWrapCheck()
    }

    private syncHorizontalScrollbar (): void {
        const scrollable = this.getScrollableElement()
        const host = this.element
        if (!scrollable || !host) {
            return
        }
        const noWrap = this.isNoWrapActive()
        const viewportWidth = host.clientWidth
        const contentWidth = this.getContentWidth()

        if (noWrap !== this.horizontalScrollbarEnabled) {
            this.horizontalScrollbarEnabled = noWrap
            scrollable.updateOptions({ horizontal: noWrap ? SCROLLBAR_AUTO : SCROLLBAR_HIDDEN })
        }

        if (!noWrap) {
            scrollable.setScrollDimensions({ width: viewportWidth, scrollWidth: viewportWidth })
            this.horizontalOffset = 0
            this.applyHorizontalOffset(0)
            return
        }

        scrollable.setScrollDimensions({ width: viewportWidth, scrollWidth: Math.max(viewportWidth, contentWidth) })
        const maxOffset = Math.max(0, contentWidth - viewportWidth)
        const targetOffset = Math.max(0, Math.min(this.horizontalOffset, maxOffset))
        const position = scrollable.getScrollPosition?.()
        if (position && Math.abs(position.scrollLeft - targetOffset) > 0.5) {
            scrollable.setScrollPosition({ scrollLeft: targetOffset })
        }
        this.applyHorizontalOffset(targetOffset)
    }

    private handleViewportScroll (e: any): void {
        if (!e?.scrollLeftChanged || !this.isNoWrapActive()) {
            return
        }
        this.applyHorizontalOffset(e.scrollLeft ?? 0)
    }

    private applyHorizontalOffset (offset: number): void {
        const active = this.isNoWrapActive()
        if (active) {
            this.horizontalOffset = offset
        }
        const screen = this.xtermCore?.screenElement
        if (screen) {
            const applied = active ? offset : 0
            const dpr = window.devicePixelRatio || 1
            const rounded = Math.round(applied * dpr) / dpr
            screen.style.transform = rounded ? `translateX(${-rounded}px)` : ''
        }
        this.updateHorizontalFollow()
    }

    private updateHorizontalFollow (): void {
        const cellWidth = this.xtermCore?._renderService?.dimensions?.css?.cell?.width ?? 0
        const viewportWidth = this.element?.clientWidth ?? 0
        if (!this.isNoWrapActive() || !cellWidth || !viewportWidth) {
            this.horizontalFollow = true
            return
        }
        const cursorLeft = this.xterm.buffer.active.cursorX * cellWidth
        const viewLeft = this.horizontalOffset
        const viewRight = viewLeft + viewportWidth
        // Follow the cursor again once it is inside the visible window (e.g. after the user
        // scrolled back to it). While the cursor is out of view, output does not move the
        // viewport, so a user reading an earlier column is not yanked away.
        this.horizontalFollow = cursorLeft >= viewLeft - 0.5 && cursorLeft + cellWidth <= viewRight + 0.5
    }

    /**
     * Keeps the cursor inside the horizontal viewport when following is active. Typing
     * (`force`) always reveals the cursor and resumes following.
     */
    private revealCursorHorizontally (force = false): void {
        if (this.disposed || !this.opened || !this.isNoWrapActive() || !this.element) {
            return
        }
        const scrollable = this.getScrollableElement()
        const cellWidth = this.xtermCore?._renderService?.dimensions?.css?.cell?.width ?? 0
        const viewportWidth = this.element.clientWidth
        if (!scrollable || !cellWidth || !viewportWidth) {
            return
        }
        const cursorLeft = this.xterm.buffer.active.cursorX * cellWidth
        const cursorRight = cursorLeft + cellWidth
        const viewLeft = this.horizontalOffset
        const viewRight = viewLeft + viewportWidth
        if (cursorLeft >= viewLeft - 0.5 && cursorRight <= viewRight + 0.5) {
            if (force) {
                this.horizontalFollow = true
            }
            return
        }
        if (force) {
            this.horizontalFollow = true
        }
        if (!this.horizontalFollow) {
            return
        }
        let target = viewLeft
        if (cursorRight > viewRight) {
            target = cursorRight - viewportWidth
        } else if (cursorLeft < viewLeft) {
            // Leave some context before the cursor instead of pinning it to the left edge.
            const margin = Math.min(16, Math.floor(viewportWidth / cellWidth / 4)) * cellWidth
            target = Math.max(0, cursorLeft - margin)
        }
        const maxOffset = Math.max(0, this.getContentWidth() - viewportWidth)
        target = Math.max(0, Math.min(target, maxOffset))
        scrollable.setScrollPosition({ scrollLeft: target })
        if (Math.abs(this.horizontalOffset - target) > 0.5) {
            this.applyHorizontalOffset(target)
        }
    }

    setZoom (zoom: number): void {
        this.zoom = zoom
        this.setFontSize()
        this.resizeHandler()
    }

    private getSearchOptions (searchOptions?: SearchOptions): ISearchOptions {
        return {
            ...searchOptions,
            decorations: {
                matchOverviewRuler: '#888888',
                activeMatchColorOverviewRuler: '#ffff00',
                matchBackground: '#888888',
                activeMatchBackground: '#ffff00',
            },
        }
    }

    private wrapSearchResult (result: boolean): SearchState {
        if (!result) {
            return { resultCount: 0 }
        }
        return this.searchState
    }

    findNext (term: string, searchOptions?: SearchOptions): SearchState {
        if (this.copyOnSelect) {
            this.preventNextOnSelectionChangeEvent = true
        }
        return this.wrapSearchResult(
            this.search.findNext(term, this.getSearchOptions(searchOptions)),
        )
    }

    findPrevious (term: string, searchOptions?: SearchOptions): SearchState {
        if (this.copyOnSelect) {
            this.preventNextOnSelectionChangeEvent = true
        }
        return this.wrapSearchResult(
            this.search.findPrevious(term, this.getSearchOptions(searchOptions)),
        )
    }

    cancelSearch (): void {
        this.search.clearDecorations()
        this.focus()
    }

    saveState (): any {
        return this.serializeAddon.serialize({
            excludeAltBuffer: true,
            excludeModes: true,
            scrollback: 1000,
        })
    }

    restoreState (state: string): void {
        this.xterm.write(state)
        this.scheduleNoWrapCheck()
    }

    supportsBracketedPaste (): boolean {
        return this.xterm.modes.bracketedPasteMode
    }

    isMouseTrackingActive (): boolean {
        return this.xterm.modes.mouseTrackingMode !== 'none'
    }

    isAlternateScreenActive (): boolean {
        return this.xterm.buffer.active.type === 'alternate'
    }

    private setFontSize () {
        const scale = Math.pow(1.1, this.zoom)
        this.xterm.options.fontSize = this.configuredFontSize * scale
        // eslint-disable-next-line @typescript-eslint/restrict-plus-operands
        this.xterm.options.lineHeight = Math.max(1, (this.configuredFontSize + this.configuredLinePadding * 2) / this.configuredFontSize)
        this.resizeHandler()
    }

    /**
     * Redraw the terminal and recover the renderer when its tab is shown again.
     * Reactivating clears stale renderer state left behind while the tab was
     * hidden, and flushes any GPU context recovery deferred until now.
     */
    reactivate (): void {
        // An app- or window-level GPU reset can blank the canvas without firing
        // xterm's per-canvas contextlost event, so pendingRendererRecovery stays
        // unset. Treat a WebGL frontend that has lost its addon as needing
        // recovery too, so a shown-but-blank pane always gets its context back
        // instead of relying on a manual window resize.
        if (this.pendingRendererRecovery || this.enableWebGL && !this.webGLAddon) {
            this.pendingRendererRecovery = true
            this.recoverRenderer()
        } else {
            // The pane is shown with a live renderer, so any earlier transient
            // losses shouldn't count against a future recovery — reset the budget
            // to avoid permanently downgrading the pane to the DOM renderer.
            this.rendererRecoveryAttempts = 0
            this.redraw()
        }
    }

    private attachWebGLAddon (): void {
        const addon = new WebglAddon()
        // xterm fires this when the GPU drops the canvas context (driver reset,
        // backgrounded app, too many live contexts).
        addon.onContextLoss(() => this.onWebGLContextLoss())
        this.xterm.loadAddon(addon)
        this.webGLAddon = addon
    }

    private onWebGLContextLoss (): void {
        disposeWebglAddon(this.webGLAddon)
        this.webGLAddon = undefined
        this.pendingRendererRecovery = true
        this.recoverRenderer()
    }

    /**
     * Recreate the WebGL renderer after a lost GPU context. A new context can
     * only be created on a visible, focused canvas, so this no-ops while the
     * tab is hidden and is retried on reactivation or window focus.
     */
    private recoverRenderer (): void {
        if (!this.pendingRendererRecovery || !this.canRecoverRenderer()) {
            return
        }
        this.pendingRendererRecovery = false
        if (this.rendererRecoveryAttempts < MAX_WEBGL_RECOVERY_ATTEMPTS) {
            this.rendererRecoveryAttempts++
            this.attachWebGLAddon()
        }
        // Once the retry budget is exhausted xterm falls back to its DOM renderer.
        this.redraw()
    }

    private canRecoverRenderer (): boolean {
        return !!this.element && this.element.offsetParent !== null && document.hasFocus()
    }

    private redraw (): void {
        const renderService = this.xtermCore._renderService
        renderService?.clear()
        // handleResize() alone is a no-op when cols/rows are unchanged
        // resizeHandler() runs a real fitAddon.fit() and an
        // explicit _renderRows(), forcing a full repaint
        this.resizeHandler()
        renderService?.handleResize(this.xterm.cols, this.xterm.rows)
    }

    private getSelectionAsHTML (): string {
        return this.serializeAddon.serializeAsHTML({ includeGlobalBackground: true, onlySelection: true  })
    }
}

/** @hidden */
export class XTermWebGLFrontend extends XTermFrontend {
    protected enableWebGL = true
}
