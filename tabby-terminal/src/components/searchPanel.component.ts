import { Component, Input, Output, EventEmitter, NgZone, OnDestroy } from '@angular/core'
import { Subject, debounceTime } from 'rxjs'
import { Frontend, SearchOptions, SearchState } from '../frontends/frontend'
import { ConfigService, NotificationsService, TranslateService } from 'tabby-core'

@Component({
    selector: 'search-panel',
    templateUrl: './searchPanel.component.pug',
    styleUrls: ['./searchPanel.component.scss'],
})
export class SearchPanelComponent implements OnDestroy {
    query = ''
    @Input() frontend: Frontend
    state: SearchState = { resultCount: 0 }
    options: SearchOptions = {
        incremental: true,
        ...this.config.store.terminal.searchOptions,
    }

    @Output() close = new EventEmitter()

    private queryChanged = new Subject<string>()
    private holdTimer: ReturnType<typeof setTimeout> | null = null
    private repeatTimer: ReturnType<typeof setInterval> | null = null
    private searchOnRelease = false

    private readonly HOLD_DELAY = 400
    private readonly REPEAT_INTERVAL = 100

    icons = {
        'case': require('../icons/case.svg'),
        regexp: require('../icons/regexp.svg'),
        wholeWord: require('../icons/whole-word.svg'),
        arrowUp: require('../icons/arrow-up.svg'),
        arrowDown: require('../icons/arrow-down.svg'),
        close: require('../icons/close.svg'),
    }

    constructor (
        private notifications: NotificationsService,
        private translate: TranslateService,
        public config: ConfigService,
        private ngZone: NgZone,
    ) {
        this.queryChanged.pipe(debounceTime(250)).subscribe(() => {
            this.findPrevious(true)
        })
    }

    onQueryChange (): void {
        this.state = { resultCount: 0 }
        this.queryChanged.next(this.query)
    }

    onKeyDown (event: KeyboardEvent): void {
        if (event.key !== 'Enter' || event.repeat) { return }
        if (this.holdTimer ?? this.repeatTimer) { return }

        this.searchOnRelease = true
        this.holdTimer = setTimeout(() => {
            this.holdTimer = null
            this.ngZone.runOutsideAngular(() => {
                this.repeatTimer = setInterval(() => {
                    this.ngZone.run(() => {
                        this.searchOnRelease = false
                        this.findPrevious()
                        if (!this.state.resultCount) {
                            // nothing to cycle through - one notice is enough
                            this.stopRepeat()
                        }
                    })
                }, this.REPEAT_INTERVAL)
            })
        }, this.HOLD_DELAY)
    }

    private stopRepeat (fireOnTap = false): void {
        if (this.holdTimer) {
            clearTimeout(this.holdTimer)
            this.holdTimer = null
        }
        if (this.repeatTimer) { clearInterval(this.repeatTimer); this.repeatTimer = null }
        // released before the first repeat, so the press has not searched yet
        const search = fireOnTap && this.searchOnRelease
        this.searchOnRelease = false
        if (search) { this.findPrevious() }
    }

    onKeyUp (event: KeyboardEvent): void {
        if (event.key !== 'Enter') { return }
        this.stopRepeat(true)
    }

    onBlur (): void {
        this.stopRepeat(false)
    }

    findNext (incremental = false): void {
        if (!this.query) {
            return
        }
        this.state = this.frontend.findNext(this.query, { ...this.options, incremental: incremental || undefined })
        if (!this.state.resultCount) {
            this.notifications.notice(this.translate.instant('Not found'))
        }
    }

    findPrevious (incremental = false): void {
        if (!this.query) {
            return
        }
        this.state = this.frontend.findPrevious(this.query, { ...this.options, incremental: incremental || undefined })
        if (!this.state.resultCount) {
            this.notifications.notice(this.translate.instant('Not found'))
        }
    }

    saveSearchOptions (): void {
        this.config.store.terminal.searchOptions.regex = this.options.regex
        this.config.store.terminal.searchOptions.caseSensitive = this.options.caseSensitive
        this.config.store.terminal.searchOptions.wholeWord = this.options.wholeWord

        this.config.save()
    }

    ngOnDestroy (): void {
        this.queryChanged.complete()
        this.stopRepeat()
    }
}
