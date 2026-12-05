export type MenuItemOptions = {
    sublabel?: string
    enabled?: boolean
    checked?: boolean
    submenu?: MenuItemOptions[]
    click?: () => void

    /** @hidden */
    commandLabel?: string

    /**
     * Stable identifier used to let the user enable/disable this item from the
     * "Context menu" settings tab. Only top-level items that set this are configurable.
     */
    id?: string
} & ({
    type: 'separator',
    label?: string,
} | {
    type?: 'normal' | 'submenu' | 'checkbox' | 'radio',
    label: string,
})
