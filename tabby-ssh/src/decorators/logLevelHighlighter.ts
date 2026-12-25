import { Injectable } from '@angular/core'
import { ConfigService } from 'tabby-core'
import { TerminalDecorator, BaseTerminalTabComponent, XTermFrontend } from 'tabby-terminal'
import { Subscription } from 'rxjs'
import { findLogLevelMatches, LogLevelHighlight } from '../services/logLevelHighlights'

const LEVEL_COLORS: Record<LogLevelHighlight, { foreground: string, background: string }> = {
    error: { foreground: '#FFFFFF', background: '#8B1E2D' },
    warning: { foreground: '#FFF7D6', background: '#805B00' },
    info: { foreground: '#EAF2FF', background: '#254B7A' },
    debug: { foreground: '#F3F4F6', background: '#4B5563' },
    success: { foreground: '#E9FBEF', background: '#23623A' },
    pending: { foreground: '#FFF7ED', background: '#9A3412' },
}

interface HighlightedLine {
    content: string
    marker: ReturnType<XTermFrontend['xterm']['registerMarker']>
    decorations: NonNullable<ReturnType<XTermFrontend['xterm']['registerDecoration']>>[]
}

@Injectable()
export class LogLevelHighlighterDecorator extends TerminalDecorator {
    private highlightedLines = new WeakMap<BaseTerminalTabComponent<any>, Map<number, HighlightedLine>>()

    constructor (private config: ConfigService) {
        super()
    }

    attach (tab: BaseTerminalTabComponent<any>): void {
        if (!this.config.store.ssh.highlightLogLevels || !(tab.frontend instanceof XTermFrontend)) {
            return
        }

        const xterm = tab.frontend.xterm
        const lines = new Map<number, HighlightedLine>()
        this.highlightedLines.set(tab, lines)
        const scan = () => this.scanVisibleLines(xterm, lines)
        const subscriptions = new Subscription()
        const parsedSubscription = xterm.onWriteParsed(scan)
        const scrollSubscription = xterm.onScroll(scan)
        subscriptions.add(() => parsedSubscription.dispose())
        subscriptions.add(() => scrollSubscription.dispose())
        this.subscribeUntilDetached(tab, subscriptions)
        this.subscribeUntilDetached(tab, new Subscription(() => this.disposeLines(lines)))
        scan()
    }

    detach (tab: BaseTerminalTabComponent<any>): void {
        this.highlightedLines.delete(tab)
        super.detach(tab)
    }

    private scanVisibleLines (xterm: XTermFrontend['xterm'], lines: Map<number, HighlightedLine>): void {
        const buffer = xterm.buffer.active
        if (buffer.type !== 'normal') {
            return
        }

        const cell = buffer.getNullCell()
        const firstLine = buffer.viewportY
        const lastLine = Math.min(buffer.length, firstLine + xterm.rows)
        for (let lineIndex = firstLine; lineIndex < lastLine; lineIndex++) {
            const line = buffer.getLine(lineIndex)
            if (!line) {
                continue
            }

            let content = ''
            const columns: number[] = []
            for (let column = 0; column < Math.min(line.length, xterm.cols); column++) {
                const currentCell = line.getCell(column, cell)
                if (!currentCell || currentCell.getWidth() === 0) {
                    continue
                }
                const chars = currentCell.getChars() || ' '
                content += chars
                // Regex offsets use UTF-16 code units, so keep the same indexing here.
                // eslint-disable-next-line @typescript-eslint/prefer-for-of
                for (let i = 0; i < chars.length; i++) {
                    columns.push(column)
                }
            }

            const current = lines.get(lineIndex)
            if (current?.content === content && !current.marker.isDisposed) {
                continue
            }
            if (current) {
                this.disposeLine(current)
                lines.delete(lineIndex)
            }

            const matches = findLogLevelMatches(content)
            if (!matches.length) {
                continue
            }

            const marker = xterm.registerMarker(lineIndex - (buffer.baseY + buffer.cursorY))

            const decorations: NonNullable<ReturnType<XTermFrontend['xterm']['registerDecoration']>>[] = []
            for (const match of matches) {
                const startColumn = columns[match.start]
                const endColumn = columns[match.start + match.length - 1]
                const colors = LEVEL_COLORS[match.level]
                const decoration = xterm.registerDecoration({
                    marker,
                    x: startColumn,
                    width: endColumn - startColumn + 1,
                    height: 1,
                    foregroundColor: colors.foreground,
                    backgroundColor: colors.background,
                    layer: 'top',
                })
                if (decoration) {
                    decorations.push(decoration)
                }
            }

            if (decorations.length) {
                lines.set(lineIndex, { content, marker, decorations })
            } else {
                marker.dispose()
            }
        }

        for (const [lineIndex, highlightedLine] of lines) {
            if (highlightedLine.marker.isDisposed) {
                this.disposeLine(highlightedLine)
                lines.delete(lineIndex)
            }
        }

        while (lines.size > 1500) {
            const oldest = lines.entries().next().value as [number, HighlightedLine]|undefined
            if (!oldest) {
                break
            }
            this.disposeLine(oldest[1])
            lines.delete(oldest[0])
        }
    }

    private disposeLine (line: HighlightedLine): void {
        for (const decoration of line.decorations) {
            decoration.dispose()
        }
        line.marker.dispose()
    }

    private disposeLines (lines: Map<number, HighlightedLine>): void {
        for (const line of lines.values()) {
            this.disposeLine(line)
        }
        lines.clear()
    }
}
