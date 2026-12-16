import { Injectable } from '@angular/core'
import { BaseTerminalTabComponent } from '../api/baseTerminalTab.component'
import { Subscription } from 'rxjs'
import { SplitTabComponent, TranslateService, AppService } from 'tabby-core'

@Injectable({ providedIn: 'root' })
export class MultifocusService {
    private inputSubscription: Subscription|null = null
    /** Kept apart from the source pane, whose parent is already gone when it is closed */
    private currentSplitTab: SplitTabComponent|null = null
    /** Panes picked for the next pane broadcast */
    private broadcastGroup = new WeakSet<BaseTerminalTabComponent<any>>()
    private warningElement: HTMLElement

    constructor (
        private app: AppService,
        translate: TranslateService,
    ) {
        this.warningElement = document.createElement('div')
        this.warningElement.className = 'broadcast-status-warning'
        this.warningElement.innerText = translate.instant('Broadcast mode. Click anywhere to cancel.')
        this.warningElement.style.display = 'none'
        document.body.appendChild(this.warningElement)
    }

    /** Returns whether a new broadcast was started */
    start (currentTab: BaseTerminalTabComponent<any>, tabs: BaseTerminalTabComponent<any>[]): boolean {
        if (this.inputSubscription !== null || !currentTab.frontend) {
            return false
        }

        if (currentTab.parent instanceof SplitTabComponent) {
            const parent = currentTab.parent
            parent._alsoFocusedTabs = tabs
            parent.layout()
            this.currentSplitTab = parent
        }

        this.inputSubscription = currentTab.frontend.input$.subscribe(data => {
            for (const tab of tabs) {
                if (tab !== currentTab) {
                    tab.sendInput(data)
                }
            }
        })
        // Closing or replacing the source pane may not blur any other pane
        this.inputSubscription.add(currentTab.destroyed$.subscribe(() => this.cancel()))
        return true
    }

    cancel (): void {
        this.warningElement.style.display = 'none'
        document.querySelector('app-root')!['style'].border = 'none'

        if (!this.inputSubscription) {
            return
        }
        this.inputSubscription.unsubscribe()
        this.inputSubscription = null
        if (this.currentSplitTab) {
            this.currentSplitTab._alsoFocusedTabs = []
            this.currentSplitTab.layout()
            this.currentSplitTab = null
        }
    }

    focusAllTabs (): void {
        let currentTab = this.app.activeTab
        if (currentTab && currentTab instanceof SplitTabComponent) {
            currentTab = currentTab.getFocusedTab()
        }
        if (!currentTab || !(currentTab instanceof BaseTerminalTabComponent)) {
            return
        }
        const tabs = this.app.tabs
            .map((t => {
                if (t instanceof BaseTerminalTabComponent) {
                    return [t]
                } else if (t instanceof SplitTabComponent) {
                    return t.getAllTabs()
                        .filter(x => x instanceof BaseTerminalTabComponent)
                } else {
                    return []
                }
            }) as (_) => BaseTerminalTabComponent<any>[])
            .flat()
        if (!this.start(currentTab, tabs)) {
            return
        }

        this.warningElement.style.display = 'block'
        document.querySelector('app-root')!['style'].border = '5px solid red'
    }

    /**
     * Broadcasts to the panes in the active tab's broadcast group,
     * or to all of its panes if the group has fewer than two
     */
    focusAllPanes (): void {
        if (this.inputSubscription) {
            // Already broadcasting: keep its targets
            return
        }
        const splitTab = this.app.activeTab
        if (!(splitTab instanceof SplitTabComponent)) {
            return
        }

        const focused = splitTab.getFocusedTab()
        if (!(focused instanceof BaseTerminalTabComponent)) {
            return
        }
        const panes = splitTab.getAllTabs().filter((t): t is BaseTerminalTabComponent<any> => t instanceof BaseTerminalTabComponent)
        const groupPanes = panes.filter(t => this.isInBroadcastGroup(t))
        const targets = groupPanes.length >= 2 ? groupPanes : panes
        // The group is picked for one broadcast only
        groupPanes.forEach(t => this.broadcastGroup.delete(t))

        // Type into a pane that is part of the broadcast
        const source = targets.includes(focused) ? focused : targets[0]
        if (source !== focused) {
            splitTab.focus(source)
        }
        this.start(source, targets)
    }

    /**
     * Adds a pane to the broadcast group, or removes it if it is already there
     */
    toggleInBroadcastGroup (pane: BaseTerminalTabComponent<any>): void {
        if (this.isInBroadcastGroup(pane)) {
            this.broadcastGroup.delete(pane)
        } else {
            this.broadcastGroup.add(pane)
        }
    }

    isInBroadcastGroup (pane: BaseTerminalTabComponent<any>): boolean {
        return this.broadcastGroup.has(pane)
    }
}
