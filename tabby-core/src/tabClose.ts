/** Shared by the tabs in one window or split close operation. */
export interface TabCloseContext {
    disconnectAll: boolean
}

export async function canCloseTabs (
    tabs: readonly { canClose: (context?: TabCloseContext) => Promise<boolean> }[],
    context: TabCloseContext | undefined = tabs.length > 1 ? { disconnectAll: false } : undefined,
): Promise<boolean> {
    for (const tab of tabs) {
        if (!await tab.canClose(context)) {
            return false
        }
    }
    return true
}
