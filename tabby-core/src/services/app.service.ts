import { Injectable, Inject } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { TranslateService } from '@ngx-translate/core'
import { Observable, Subject, BehaviorSubject, AsyncSubject, takeUntil, debounceTime } from 'rxjs'

import { BaseTabComponent } from '../components/baseTab.component'
import { SplitTabComponent } from '../components/splitTab.component'
import { RenameTabModalComponent } from '../components/renameTabModal.component'
import { SelectorOption } from '../api/selector'
import { RecoveryToken } from '../api/tabRecovery'
import { BootstrapData, BOOTSTRAP_DATA } from '../api/mainProcess'
import { HostWindowService } from '../api/hostWindow'
import { HostAppService } from '../api/hostApp'
import { PlatformService } from '../api/platform'

import { ConfigService } from './config.service'
import { TabRecoveryService } from './tabRecovery.service'
import { TabsService, NewTabParameters } from './tabs.service'
import { SelectorService } from './selector.service'

class CompletionObserver {
    get done$ (): Observable<void> { return this.done }
    get destroyed$ (): Observable<void> { return this.destroyed }
    private done = new AsyncSubject<void>()
    private destroyed = new AsyncSubject<void>()
    private interval: number

    constructor (private tab: BaseTabComponent) {
        this.interval = setInterval(() => this.tick(), 1000) as any
        this.tab.destroyed$.pipe(takeUntil(this.destroyed$)).subscribe(() => this.stop())
    }

    async tick () {
        if (!await this.tab.getCurrentProcess()) {
            this.done.next()
            this.stop()
        }
    }

    stop () {
        clearInterval(this.interval)
        this.destroyed.next()
        this.destroyed.complete()
        this.done.complete()
    }
}

@Injectable({ providedIn: 'root' })
export class AppService {
    tabs: BaseTabComponent[] = []

    get activeTab (): BaseTabComponent|null { return this._activeTab ?? null }

    /** Tabs ordered by last use, most-recent first */
    get mruTabs (): BaseTabComponent[] { return this._mruTabs }

    private lastTabIndex = 0
    private _activeTab: BaseTabComponent | null = null
    private closedTabsStack: RecoveryToken[] = []

    /** MRU list – most-recently-used tab is at index 0 */
    private _mruTabs: BaseTabComponent[] = []
    /** Index into _mruTabs that the user is currently browsing (0 = "selected before traversal started") */
    private mruTraversalIndex = 0
    /** True while the user is holding a modifier and cycling through the MRU list */
    private mruTraversing = false
    /** Set to true inside nextMRUTab/previousMRUTab so selectTab() skips the MRU update */
    private skipMRUUpdate = false
    /** Tabs that are being closed, including those waiting for the user to confirm it */
    private closingTabs = new Set<BaseTabComponent>()

    private activeTabChange = new Subject<BaseTabComponent|null>()
    private tabsChanged = new Subject<void>()
    private tabOpened = new Subject<BaseTabComponent>()
    private tabRemoved = new Subject<BaseTabComponent>()
    private tabClosed = new Subject<BaseTabComponent>()
    private tabDragActive = new BehaviorSubject<BaseTabComponent|null>(null)
    private ready = new AsyncSubject<void>()
    private recoveryStateChangedHint = new Subject<void>()

    private completionObservers = new Map<BaseTabComponent, CompletionObserver>()

    get activeTabChange$ (): Observable<BaseTabComponent|null> { return this.activeTabChange }
    get tabOpened$ (): Observable<BaseTabComponent> { return this.tabOpened }
    get tabsChanged$ (): Observable<void> { return this.tabsChanged }
    get tabRemoved$ (): Observable<BaseTabComponent> { return this.tabRemoved }
    get tabClosed$ (): Observable<BaseTabComponent> { return this.tabClosed }
    get tabDragActive$ (): Observable<BaseTabComponent|null> { return this.tabDragActive }

    /** Fires once when the app is ready */
    get ready$ (): Observable<void> { return this.ready }

    /** @hidden */
    private constructor (
        private config: ConfigService,
        private hostApp: HostAppService,
        private hostWindow: HostWindowService,
        private tabRecovery: TabRecoveryService,
        private tabsService: TabsService,
        private selector: SelectorService,
        private ngbModal: NgbModal,
        private platform: PlatformService,
        private translate: TranslateService,
        @Inject(BOOTSTRAP_DATA) private bootstrapData: BootstrapData,
    ) {
        this.tabsChanged$.subscribe(() => {
            this.recoveryStateChangedHint.next()
        })

        setInterval(() => {
            this.recoveryStateChangedHint.next()
        }, 30000)

        this.recoveryStateChangedHint.pipe(debounceTime(1000)).subscribe(() => {
            this.tabRecovery.saveTabs(this.tabs)
        })

        config.ready$.toPromise().then(async () => {
            if (this.bootstrapData.isMainWindow) {
                if (config.store.recoverTabs) {
                    const tabs = await this.tabRecovery.recoverTabs()
                    for (const tab of tabs) {
                        this.openNewTabRaw(tab)
                    }
                }
                /** Continue to store the tabs even if the setting is currently off */
                this.tabRecovery.enabled = true
            }
        })

        this.tabClosed$.subscribe(async () => {
            if (!this.tabs.length && this.config.store.appearance.lastTabClosesWindow) {
                try {
                    await this.tabRecovery.saveTabs(this.tabs)
                } catch (error) {
                    console.warn('Could not save the recovery state before closing the window:', error)
                }
                this.hostWindow.close()
            }
        })

        hostWindow.windowFocused$.subscribe(() => this._activeTab?.emitFocused())
    }

    addTabRaw (tab: BaseTabComponent, index: number|null = null): void {
        if (index !== null) {
            this.tabs.splice(index, 0, tab)
        } else {
            this.tabs.push(tab)
        }

        this.selectTab(tab)
        this.tabsChanged.next()
        this.tabOpened.next(tab)

        if (this.bootstrapData.isMainWindow) {
            tab.recoveryStateChangedHint$.subscribe(() => {
                this.recoveryStateChangedHint.next()
            })
        }

        tab.titleChange$.subscribe(title => {
            if (tab === this._activeTab) {
                this.hostWindow.setTitle(title)
            }
        })

        tab.destroyed$.subscribe(() => {
            this.removeTab(tab)
            this.tabRemoved.next(tab)
            this.tabClosed.next(tab)
        })

        if (tab instanceof SplitTabComponent) {
            tab.tabAdded$.subscribe(() => this.emitTabsChanged())
            tab.tabRemoved$.subscribe(() => this.emitTabsChanged())
            tab.tabAdopted$.subscribe(t => {
                this.removeTab(t)
                this.tabRemoved.next(t)
            })
        }
    }

    removeTab (tab: BaseTabComponent): void {
        const newIndex = Math.min(this.tabs.length - 2, this.tabs.indexOf(tab))
        this.tabs = this.tabs.filter((x) => x !== tab)
        this._mruTabs = this._mruTabs.filter(t => t !== tab)
        if (this.mruTraversalIndex >= this._mruTabs.length) {
            this.mruTraversalIndex = Math.max(0, this._mruTabs.length - 1)
        }
        if (tab === this._activeTab) {
            this.selectTab(this.tabs[newIndex])
        }
        this.tabsChanged.next()
    }

    /**
     * Adds a new tab **without** wrapping it in a SplitTabComponent
     * @param inputs  Properties to be assigned on the new tab component instance
     */
    openNewTabRaw <T extends BaseTabComponent> (params: NewTabParameters<T>): T {
        const tab = this.tabsService.create(params)
        this.addTabRaw(tab)
        return tab
    }

    /**
     * Adds a new tab while wrapping it in a SplitTabComponent
     * @param inputs  Properties to be assigned on the new tab component instance
     */
    openNewTab <T extends BaseTabComponent> (params: NewTabParameters<T>): T {
        if (params.type as any === SplitTabComponent) {
            return this.openNewTabRaw(params)
        }
        const tab = this.tabsService.create(params)
        this.wrapAndAddTab(tab)
        return tab
    }

    /**
     * Adds an existing tab while wrapping it in a SplitTabComponent
     */
    wrapAndAddTab (tab: BaseTabComponent): SplitTabComponent {
        const splitTab = this.tabsService.create({ type: SplitTabComponent })
        splitTab.addTab(tab, null, 'r')
        this.addTabRaw(splitTab)
        return splitTab
    }

    async reopenLastTab (): Promise<BaseTabComponent|null> {
        const token = this.closedTabsStack.pop()
        if (token) {
            const recoveredTab = await this.tabRecovery.recoverTab(token)
            if (recoveredTab) {
                const tab = this.tabsService.create(recoveredTab)
                if (this.activeTab) {
                    this.addTabRaw(tab, this.tabs.indexOf(this.activeTab) + 1)
                } else {
                    this.addTabRaw(tab)
                }
                return tab
            }
        }
        return null
    }

    selectTab (tab: BaseTabComponent|null): void {
        if (tab && this._activeTab === tab) {
            this._activeTab.emitFocused()
            return
        }
        // Stepping through the MRU list shouldn't rewrite "last tab" on every step -
        // after a traversal it should still point at where the traversal started.
        if (!this.skipMRUUpdate) {
            if (this._activeTab && this.tabs.includes(this._activeTab)) {
                this.lastTabIndex = this.tabs.indexOf(this._activeTab)
            } else {
                this.lastTabIndex = 0
            }
        }
        if (this._activeTab) {
            this._activeTab.clearActivity()
            this._activeTab.emitBlurred()
            this._activeTab.emitVisibility(false)
        }
        this._activeTab = tab
        this.activeTabChange.next(tab)
        setImmediate(() => {
            this._activeTab?.emitFocused()
            this._activeTab?.emitVisibility(true)
        })
        const active = this._activeTab
        this.hostWindow.setTitle(active ? active.customTitle || active.title : undefined)

        // Keep the MRU list up-to-date. nextMRUTab/previousMRUTab set skipMRUUpdate so the
        // list stays stable while the user is cycling through it.
        if (!this.skipMRUUpdate && tab) {
            this._mruTabs = [tab, ...this._mruTabs.filter(t => t !== tab)]
            // Any non-MRU selection commits an ongoing traversal.
            this.mruTraversalIndex = 0
            this.mruTraversing = false
        }
    }

    getParentTab (tab: BaseTabComponent): SplitTabComponent|null {
        for (const topLevelTab of this.tabs) {
            if (topLevelTab instanceof SplitTabComponent) {
                if (topLevelTab.getAllTabs().includes(tab)) {
                    return topLevelTab
                }
            }
        }
        return null
    }

    /** Switches between the current tab and the previously active one */
    toggleLastTab (): void {
        if (!this.lastTabIndex || this.lastTabIndex >= this.tabs.length) {
            this.lastTabIndex = 0
        }
        this.selectTab(this.tabs[this.lastTabIndex])
    }

    /**
     * Switch to the next tab in Most-Recently-Used order.
     * Call [[commitMRUTraversal]] when the user releases the modifier key.
     */
    nextMRUTab (): void {
        this.stepMRUTab(1)
    }

    /**
     * Switch to the previous tab in Most-Recently-Used order.
     * Call [[commitMRUTraversal]] when the user releases the modifier key.
     */
    previousMRUTab (): void {
        this.stepMRUTab(-1)
    }

    private stepMRUTab (delta: number): void {
        const count = this._mruTabs.length
        if (count <= 1) {
            return
        }
        if (!this.mruTraversing) {
            this.mruTraversing = true
            this.mruTraversalIndex = 0
        }
        this.mruTraversalIndex = (this.mruTraversalIndex + delta + count) % count
        this.skipMRUUpdate = true
        this.selectTab(this._mruTabs[this.mruTraversalIndex])
        this.skipMRUUpdate = false
    }

    /**
     * Finish an MRU traversal session: move the currently-previewed tab to the
     * front of the MRU list so the next traversal starts from it.
     * Should be called when the user releases the modifier key.
     */
    commitMRUTraversal (): void {
        if (!this.mruTraversing || !this._mruTabs.length) {
            this.mruTraversing = false
            return
        }
        const selectedTab = this._mruTabs[this.mruTraversalIndex]
        this.mruTraversing = false
        this.mruTraversalIndex = 0
        this._mruTabs = [selectedTab, ...this._mruTabs.filter(t => t !== selectedTab)]
    }

    nextTab (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            if (tabIndex < this.tabs.length - 1) {
                this.selectTab(this.tabs[tabIndex + 1])
            } else if (this.config.store.appearance.cycleTabs) {
                this.selectTab(this.tabs[0])
            }
        }
    }

    previousTab (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            if (tabIndex > 0) {
                this.selectTab(this.tabs[tabIndex - 1])
            } else if (this.config.store.appearance.cycleTabs) {
                this.selectTab(this.tabs[this.tabs.length - 1])
            }
        }
    }

    moveSelectedTabLeft (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            const bounds = this.getTabReorderBounds(this._activeTab)
            if (tabIndex > bounds.min) {
                this.swapTabs(this._activeTab, this.tabs[tabIndex - 1])
            } else if (this.config.store.appearance.cycleTabs && bounds.max > bounds.min) {
                this.moveTabToIndex(this._activeTab, bounds.max)
            }
        }
    }

    moveSelectedTabRight (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            const bounds = this.getTabReorderBounds(this._activeTab)
            if (tabIndex < bounds.max) {
                this.swapTabs(this._activeTab, this.tabs[tabIndex + 1])
            } else if (this.config.store.appearance.cycleTabs && bounds.max > bounds.min) {
                this.moveTabToIndex(this._activeTab, bounds.min)
            }
        }
    }

    swapTabs (a: BaseTabComponent, b: BaseTabComponent): void {
        const i1 = this.tabs.indexOf(a)
        const i2 = this.tabs.indexOf(b)
        if (i1 === -1 || i2 === -1 || a.pinned !== b.pinned) {
            return
        }
        this.tabs[i1] = b
        this.tabs[i2] = a
        this.tabsChanged.next()
    }

    getPinnedTabCount (): number {
        return this.tabs.filter(x => x.pinned).length
    }

    pinTab (tab: BaseTabComponent): void {
        if (tab.pinned) {
            return
        }
        tab.pinned = true
        this.moveTabToIndex(tab, this.getPinnedTabCount() - 1)
    }

    unpinTab (tab: BaseTabComponent): void {
        if (!tab.pinned) {
            return
        }
        tab.pinned = false
        this.moveTabToIndex(tab, this.getPinnedTabCount())
    }

    toggleTabPinned (tab: BaseTabComponent): void {
        if (tab.pinned) {
            this.unpinTab(tab)
        } else {
            this.pinTab(tab)
        }
    }

    getTabReorderBounds (tab: BaseTabComponent): { min: number, max: number } {
        if (!this.tabs.includes(tab)) {
            return { min: 0, max: Math.max(this.tabs.length - 1, 0) }
        }
        if (tab.pinned) {
            return {
                min: 0,
                max: Math.max(this.getPinnedTabCount() - 1, 0),
            }
        }
        return {
            min: this.getPinnedTabCount(),
            max: Math.max(this.tabs.length - 1, 0),
        }
    }

    clampTabIndexToBounds (tab: BaseTabComponent, index: number): number {
        const bounds = this.getTabReorderBounds(tab)
        return Math.max(bounds.min, Math.min(bounds.max, index))
    }

    moveTabToIndex (tab: BaseTabComponent, index: number): void {
        const currentIndex = this.tabs.indexOf(tab)
        if (currentIndex === -1) {
            return
        }
        const targetIndex = this.clampTabIndexToBounds(tab, index)
        if (currentIndex === targetIndex) {
            this.tabsChanged.next()
            return
        }
        this.tabs.splice(currentIndex, 1)
        this.tabs.splice(targetIndex, 0, tab)
        this.tabsChanged.next()
    }

    renameTab (tab: BaseTabComponent): void {
        const modal = this.ngbModal.open(RenameTabModalComponent)
        modal.componentInstance.value = tab.customTitle || tab.title
        modal.result.then(result => {
            tab.setCustomTitle(result)
            if (tab === this._activeTab) {
                this.hostWindow.setTitle(tab.customTitle || tab.title)
            }
            this.emitTabsChanged()
        }).catch(() => null)
    }

    /** @hidden */
    emitTabsChanged (): void {
        this.tabsChanged.next()
    }

    /**
     * @param checkCanClose  Allow the tab and the user to prevent it from being closed
     * @param confirmed  The user has already agreed to close the tab
     */
    async closeTab (tab: BaseTabComponent, checkCanClose?: boolean, ignorePinned = false, confirmed = false): Promise<void> {
        if (!this.tabs.includes(tab)) {
            return
        }
        if (tab.effectivelyPinned && !ignorePinned) {
            return
        }
        // A double click on the close button must not ask twice
        if (checkCanClose && this.config.store.appearance.confirmTabClose && this.closingTabs.has(tab)) {
            return
        }
        this.closingTabs.add(tab)
        try {
            if (checkCanClose && !await this.canCloseTab(tab, confirmed)) {
                return
            }
            const token = await this.tabRecovery.getFullRecoveryToken(tab, { includeState: true })
            if (token) {
                this.closedTabsStack.push(token)
                this.closedTabsStack = this.closedTabsStack.slice(-5)
            }
            tab.destroy()
        } finally {
            this.closingTabs.delete(tab)
        }
    }

    /**
     * Closes several tabs. If closing a tab has to be confirmed, asks once for all of them
     */
    async closeTabs (tabs: BaseTabComponent[]): Promise<void> {
        tabs = tabs.filter(x => !x.effectivelyPinned)
        const askOnce = tabs.length > 1 && this.config.store.appearance.confirmTabClose
        if (askOnce && !await this.askToClose(this.translate.instant('Close {count} tabs?', { count: tabs.length }))) {
            return
        }
        for (const tab of tabs) {
            this.closeTab(tab, true, false, askOnce)
        }
    }

    /**
     * Closes a pane. Closing the last pane closes its tab, which may have to be confirmed
     */
    async closePane (pane: BaseTabComponent): Promise<void> {
        const parent = this.getParentTab(pane)
        const closing = parent?.getAllTabs().length === 1 ? parent : pane
        if (this.tabs.includes(closing) && this.config.store.appearance.confirmTabClose) {
            await this.closeTab(closing, true)
        } else {
            pane.destroy()
        }
    }

    private async canCloseTab (tab: BaseTabComponent, confirmed: boolean): Promise<boolean> {
        const canClose = await tab.canClose()
        if (canClose !== true || confirmed || !this.config.store.appearance.confirmTabClose) {
            return !!canClose
        }
        const agreed = await this.askToClose(this.translate.instant('Close "{name}"?', { name: tab.displayTitle }))
        // The tab may have closed itself while the question was open
        return agreed && this.tabs.includes(tab)
    }

    private async askToClose (message: string): Promise<boolean> {
        return (await this.platform.showMessageBox({
            type: 'warning',
            message,
            buttons: [
                this.translate.instant('Close'),
                this.translate.instant('Cancel'),
            ],
            defaultId: 0,
            cancelId: 1,
        })).response === 0
    }

    async duplicateTab (tab: BaseTabComponent): Promise<BaseTabComponent|null> {
        const dup = await this.tabsService.duplicate(tab)
        if (dup) {
            this.addTabRaw(dup, this.tabs.indexOf(tab) + 1)
        }
        return dup
    }

    async restartTab (tab: BaseTabComponent): Promise<BaseTabComponent|null> {
        if (!this.tabs.includes(tab)) {
            return null
        }

        const token = await this.tabRecovery.getFullRecoveryToken(tab, { includeState: true })
        if (!token) {
            return null
        }

        const recoveredTab = await this.tabRecovery.recoverTab(token)
        if (!recoveredTab) {
            return null
        }

        const reopened = this.tabsService.create(recoveredTab)
        this.addTabRaw(reopened, this.tabs.indexOf(tab) + 1)
        await this.closeTab(tab, false, true)

        return reopened
    }

    /**
     * Attempts to close all tabs, returns false if one of the tabs blocked closure
     */
    async closeAllTabs (): Promise<boolean> {
        for (const tab of this.tabs) {
            if (!await tab.canClose()) {
                return false
            }
        }
        for (const tab of this.tabs) {
            tab.destroy(true)
        }
        return true
    }

    async closeWindow (): Promise<void> {
        await this.tabRecovery.saveTabs(this.tabs)
        this.tabRecovery.enabled = false
        if (await this.closeAllTabs()) {
            this.hostWindow.close()
        } else {
            this.tabRecovery.enabled = true
        }
    }

    /** @hidden */
    emitReady (): void {
        this.ready.next()
        this.ready.complete()
        this.hostApp.emitReady()
    }

    /** @hidden */
    emitTabDragStarted (tab: BaseTabComponent): void {
        this.tabDragActive.next(tab)
    }

    /** @hidden */
    emitTabDragEnded (): void {
        this.tabDragActive.next(null)
    }

    /**
     * Returns an observable that fires once
     * the tab's internal "process" (see [[BaseTabProcess]]) completes
     */
    observeTabCompletion (tab: BaseTabComponent): Observable<void> {
        if (!this.completionObservers.has(tab)) {
            const observer = new CompletionObserver(tab)
            observer.destroyed$.subscribe(() => {
                this.stopObservingTabCompletion(tab)
            })
            this.completionObservers.set(tab, observer)
        }
        return this.completionObservers.get(tab)!.done$
    }

    stopObservingTabCompletion (tab: BaseTabComponent): void {
        this.completionObservers.delete(tab)
    }

    // Deprecated
    showSelector <T> (name: string, options: SelectorOption<T>[]): Promise<T> {
        return this.selector.show(name, options)
    }

    explodeTab (tab: SplitTabComponent): SplitTabComponent[] {
        const result: SplitTabComponent[] = []
        for (const child of tab.getAllTabs().slice(1)) {
            tab.removeTab(child)
            result.push(this.wrapAndAddTab(child))
        }
        return result
    }

    combineTabsInto (into: SplitTabComponent): void {
        this.explodeTab(into)

        let allChildren: BaseTabComponent[] = []
        for (const tab of this.tabs) {
            if (into === tab) {
                continue
            }
            let children = [tab]
            if (tab instanceof SplitTabComponent) {
                children = tab.getAllTabs()
            }
            allChildren = allChildren.concat(children)
        }

        let x = 1
        let previous: BaseTabComponent|null = null
        const stride = Math.ceil(Math.sqrt(allChildren.length + 1))
        for (const child of allChildren) {
            into.add(child, x ? previous : null, x ? 'r' : 'b')
            previous = child
            x = (x + 1) % stride
        }

        into.equalize()
    }
}
