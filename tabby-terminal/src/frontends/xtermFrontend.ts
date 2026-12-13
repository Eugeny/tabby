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

// How often to check the glyph atlas against terminal.webGLAtlasBudgetMB.
const WEBGL_ATLAS_CHECK_INTERVAL = 60 * 1000

type AnyWebGLContext = WebGLRenderingContext | WebGL2RenderingContext

function collectWebGLContexts (canvases: HTMLCanvasElement[]): AnyWebGLContext[] {
    const contexts: AnyWebGLContext[] = []
    for (const canvas of canvases) {
        try {
            // getContext returns the existing context for the type a canvas was
            // created with and null for any other type, so this never creates
            // a context on xterm's 2D layers.
            const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl')
            if (gl) {
                contexts.push(gl)
            }
        } catch {
            // A detached or already-lost canvas; nothing to release.
        }
    }
    return contexts
}

function loseWebGLContexts (contexts: AnyWebGLContext[]): void {
    for (const gl of contexts) {
        try {
            gl.getExtension('WEBGL_lose_context')?.loseContext()
        } catch {
            // Context already gone.
        }
    }
}

// A 0x0 canvas has no GPU backing store. Only canvases the renderer has already
// removed from the DOM are touched; live layers (overview ruler, images) keep theirs.
function releaseCanvasBackingStores (canvases: HTMLCanvasElement[]): void {
    for (const canvas of canvases) {
        if (!canvas.isConnected) {
            canvas.width = 0
            canvas.height = 0
        }
    }
}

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
    private rendererReleasedWhileHidden = false
    private atlasBudgetTimer?: ReturnType<typeof setInterval>

    // Attached WebGL frontends, so an over-budget glyph atlas can be dropped by
    // every terminal sharing it at once.
    private static webGLFrontends = new Set<XTermFrontend>()
    // Atlases already rebuilt once. One that survived its rebuild is still held
    // by a renderer outside webGLFrontends, so it is never retried.
    private static rebuiltAtlases = new WeakSet()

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

        this.xterm = new Terminal({
            allowTransparency: true,
            allowProposedApi: true,
            overviewRuler: { width: 8 },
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

        this.xterm.onBinary(data => {
            this.input.next(Buffer.from(data, 'binary'))
        })
        this.xterm.onData(data => {
            this.input.next(Buffer.from(data, 'utf-8'))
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
            this.xterm.loadAddon(new ImageAddon({
                // Decoded images are kept as canvases; the addon default is 128 MB per terminal.
                storageLimit: this.configService.store.terminal.imageStorageLimitMB,
            }))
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

                    this.fitAddon.fit()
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
        })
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
            XTermFrontend.webGLFrontends.add(this)
            this.atlasBudgetTimer = setInterval(() => this.enforceAtlasBudget(), WEBGL_ATLAS_CHECK_INTERVAL)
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
        if (this.atlasBudgetTimer !== undefined) {
            clearInterval(this.atlasBudgetTimer)
            this.atlasBudgetTimer = undefined
        }
        XTermFrontend.webGLFrontends.delete(this)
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
        // Lose the GL context and drop every canvas backing store now instead
        // of waiting for garbage collection, which GPU pressure never triggers.
        const canvases = this.collectCanvases()
        this.releaseWebGLAddon()
        this.xterm.dispose()
        releaseCanvasBackingStores(canvases)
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
    }

    clear (): void {
        this.xterm.clear()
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
     * hidden, brings back a renderer released by deactivate(), and flushes any
     * GPU context recovery deferred until now.
     */
    reactivate (): void {
        if (this.rendererReleasedWhileHidden) {
            // A planned re-attach after deactivate(): this is not a lost
            // context and must not spend the recovery budget below.
            this.rendererReleasedWhileHidden = false
            if (this.isAttachActive()) {
                this.attachWebGLAddon()
            }
            this.pendingRendererRecovery = false
            this.rendererRecoveryAttempts = 0
            this.redraw()
        } else if (this.pendingRendererRecovery || this.enableWebGL && !this.webGLAddon) {
            // An app- or window-level GPU reset can blank the canvas without firing
            // xterm's per-canvas contextlost event, so pendingRendererRecovery stays
            // unset. Treat a WebGL frontend that has lost its addon as needing
            // recovery too, so a shown-but-blank pane always gets its context back
            // instead of relying on a manual window resize.
            this.pendingRendererRecovery = true
            this.recoverRenderer()
        } else {
            // The pane is shown with a live renderer, so any earlier transient
            // losses shouldn't count against a future recovery — reset the budget
            // to avoid permanently downgrading the pane to the DOM renderer.
            this.rendererRecoveryAttempts = 0
            this.redraw()
        }
        this.enforceAtlasBudget()
    }

    /**
     * Release the renderer of a tab that has stayed hidden for a while. Tabby
     * parks inactive tabs off-screen rather than display:none, so without this
     * every background tab keeps two to three window-sized RGBA buffers, a 2D
     * link layer and a full copy of the glyph atlas on the GPU indefinitely.
     * reactivate() brings the renderer back when the tab is shown.
     */
    deactivate (): void {
        if (!this.isAttachActive() || this.pendingRendererRecovery) {
            return
        }
        if (!this.webGLAddon) {
            return
        }
        this.releaseWebGLAddon()
        this.rendererReleasedWhileHidden = true
    }

    private attachWebGLAddon (): void {
        if (this.webGLAddon) {
            return
        }
        const addon = new WebglAddon()
        // xterm fires this when the GPU drops the canvas context (driver reset,
        // backgrounded app, too many live contexts).
        addon.onContextLoss(() => this.onWebGLContextLoss())
        this.xterm.loadAddon(addon)
        this.webGLAddon = addon
        // A new tab is reactivated before it is attached, which leaves this set
        this.pendingRendererRecovery = false
    }

    /**
     * Dispose the WebGL addon and lose its GL context explicitly. The addon's
     * own dispose() only detaches the canvas; the context and its drawing
     * buffers stay allocated until garbage collection, which GPU pressure
     * never triggers.
     */
    private releaseWebGLAddon (): void {
        const addon = this.webGLAddon
        if (!addon) {
            return
        }
        const canvases = this.collectCanvases()
        const contexts = collectWebGLContexts(canvases)
        this.webGLAddon = undefined
        disposeWebglAddon(addon)
        loseWebGLContexts(contexts)
        releaseCanvasBackingStores(canvases)
    }

    private collectCanvases (): HTMLCanvasElement[] {
        return Array.from(this.xterm.element?.querySelectorAll('canvas') ?? [])
    }

    private textureAtlas (): any {
        return (this.webGLAddon as any)?._renderer?._charAtlas
    }

    private atlasBytes (): number {
        const pages: any[] | undefined = this.textureAtlas()?.pages
        if (!Array.isArray(pages)) {
            return 0
        }
        let bytes = 0
        for (const page of pages) {
            if (page?.canvas) {
                bytes += page.canvas.width * page.canvas.height * 4
            }
        }
        return bytes
    }

    /**
     * Rebuild the glyph atlas once it outgrows its budget. xterm never evicts
     * glyphs, the atlas is shared by every terminal with the same font and
     * theme, and each of their GPU contexts holds a full copy plus mipmaps.
     * clearTextureAtlas() frees none of it: it blanks the pages but keeps them,
     * and xterm never writes to a merged page again. xterm only disposes an
     * atlas once no renderer uses it, so every terminal sharing this one drops
     * its renderer and creates a new one, which starts a fresh atlas.
     */
    private enforceAtlasBudget (): void {
        const budgetMB = this.configService.store.terminal.webGLAtlasBudgetMB
        const atlas = this.textureAtlas()
        if (!atlas || !(budgetMB > 0) || XTermFrontend.rebuiltAtlases.has(atlas)) {
            return
        }
        if (this.atlasBytes() <= budgetMB * 1024 * 1024) {
            return
        }
        XTermFrontend.rebuiltAtlases.add(atlas)
        const owners = Array.from(XTermFrontend.webGLFrontends).filter(frontend => frontend.textureAtlas() === atlas)
        // Release them all before recreating any: a renderer created while
        // another one still holds the atlas would pick the same atlas back up.
        for (const frontend of owners) {
            frontend.releaseWebGLAddon()
        }
        for (const frontend of owners) {
            frontend.attachWebGLAddon()
            frontend.redraw()
        }
    }

    private onWebGLContextLoss (): void {
        this.releaseWebGLAddon()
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
        const element = this.element
        if (!element?.offsetParent || !document.hasFocus()) {
            return false
        }
        // Inactive tabs are parked off-screen rather than display:none, so a
        // non-null offsetParent does not mean the pane is on screen. Recovering
        // an off-screen pane would only create a context that Chromium may
        // evict again before the tab is ever shown.
        const rect = element.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
            && rect.right > 0 && rect.bottom > 0
            && rect.left < window.innerWidth && rect.top < window.innerHeight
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
