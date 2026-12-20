/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, ElementRef, Input, HostBinding, HostListener, NgZone, ViewChild } from '@angular/core'
import { auditTime } from 'rxjs'

import { BaseTabComponent, TabProgress } from './baseTab.component'
// must load before app.service: splitTab <-> app.service is a cycle that only resolves in this order
import { SplitTabComponent } from './splitTab.component'
import { AppService } from '../services/app.service'
import { HostAppService, Platform } from '../api/hostApp'
import { ConfigService } from '../services/config.service'
import { CommandService } from '../services/commands.service'
import { MenuItemOptions } from '../api/menu'
import { PlatformService } from '../api/platform'
import { CommandContext, CommandLocation } from '../api/commands'

import { BaseComponent } from './base.component'

/** The close button that the current click or double click started on, which may have been hidden */
let pressedCloseButton: { tab: BaseTabComponent, hidden: boolean }|null = null

/** @hidden */
@Component({
    selector: 'tab-header',
    templateUrl: './tabHeader.component.pug',
    styleUrls: ['./tabHeader.component.scss'],
})
export class TabHeaderComponent extends BaseComponent {
    @Input() index: number
    @Input() @HostBinding('class.active') active: boolean
    @Input() tab: BaseTabComponent
    @Input() progress: TabProgress
    @ViewChild('closeButton') closeButton?: ElementRef<HTMLElement>
    Platform = Platform

    constructor (
        public app: AppService,
        public config: ConfigService,
        public hostApp: HostAppService,
        private platform: PlatformService,
        private commands: CommandService,
        private zone: NgZone,
    ) {
        super()
    }

    ngOnInit () {
        this.subscribeUntilDestroyed(this.tab.progress$.pipe(
            auditTime(300),
        ), progress => {
            this.zone.run(() => {
                this.progress = progress
            })
        })
    }

    async buildContextMenu (): Promise<MenuItemOptions[]> {
        const contexts: CommandContext[] = [{ tab: this.tab }]

        // Top-level tab menu
        if (this.tab instanceof SplitTabComponent) {
            const tab = this.tab.getFocusedTab()
            if (tab) {
                contexts.push({ tab })
            }
        }

        return this.commands.buildContextMenu(contexts, CommandLocation.TabHeaderMenu)
    }

    onTabDragStart (tab: BaseTabComponent) {
        this.app.emitTabDragStarted(tab)
    }

    onTabDragEnd () {
        setTimeout(() => {
            this.app.emitTabDragEnded()
            this.app.emitTabsChanged()
        })
    }

    @HostBinding('class.flex-width') get isFlexWidthEnabled (): boolean {
        return this.config.store.appearance.flexTabs
    }

    @HostBinding('style.background-color') get tintedActiveTabBackground (): string|null {
        if (!this.active || !this.tab.color) {
            return null
        }
        return `color-mix(in srgb, ${this.tab.color} 20%, var(--body-bg))`
    }

    /** The hidden buttons keep their place, so that nothing moves under the cursor once the tab is selected */
    get areButtonsHidden (): boolean {
        return !this.active && this.config.store.terminal.hideCloseButtonOnInactiveTabs
    }

    onOptionsButtonClick ($event: MouseEvent): void {
        if (!this.isButtonClickIgnored($event)) {
            this.onContextMenu($event)
        }
    }

    onCloseButtonClick ($event: MouseEvent): void {
        if (!this.isButtonClickIgnored($event)) {
            this.app.closeTab(this.tab, true)
        }
    }

    @HostListener('dblclick', ['$event']) onDoubleClick ($event: MouseEvent): void {
        $event.stopPropagation()
        const { hideCloseButtonOnInactiveTabs, doubleClickClosesInactiveTabs } = this.config.store.terminal
        if (pressedCloseButton && hideCloseButtonOnInactiveTabs && doubleClickClosesInactiveTabs) {
            // If the button was visible, the first click has closed its tab, and this may be the next one
            if (pressedCloseButton.hidden && pressedCloseButton.tab === this.tab) {
                this.app.closeTab(this.tab, true)
            }
            return
        }
        this.app.renameTab(this.tab)
    }

    @HostListener('mousedown', ['$event']) async onMouseDown ($event: MouseEvent) {
        if ($event.detail === 1) {
            pressedCloseButton = this.isOnCloseButton($event) ? { tab: this.tab, hidden: this.areButtonsHidden } : null
        }
        if ($event.which === 2) {
            $event.preventDefault()
        }
    }

    @HostListener('mouseup', ['$event']) async onMouseUp ($event: MouseEvent) {
        if ($event.which === 2) {
            this.app.closeTab(this.tab, true)
        }
    }

    @HostListener('contextmenu', ['$event']) async onContextMenu ($event: MouseEvent) {
        $event.preventDefault()
        this.platform.popupContextMenu(await this.buildContextMenu(), $event)
    }

    /** A click that should only select the tab, even though it has reached one of the buttons */
    private isButtonClickIgnored ($event: MouseEvent): boolean {
        // The theme animates the buttons, so they still get clicks for a moment after the tab is deselected
        if (this.areButtonsHidden) {
            return true
        }
        // The first click of a double click may have selected the tab and revealed the button
        return $event.detail > 1 && this.config.store.terminal.hideCloseButtonOnInactiveTabs
    }

    /** A hidden button gets no events of its own */
    private isOnCloseButton ($event: MouseEvent): boolean {
        const box = this.closeButton?.nativeElement.getBoundingClientRect()
        return !!box && $event.clientX >= box.left && $event.clientX < box.right && $event.clientY >= box.top && $event.clientY < box.bottom
    }
}
