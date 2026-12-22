import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { SplitTabComponent, app, config, openLocal, tracker } from './harness.ts'

const settings = () => config.store.agents
const report = (p: any, state: string) => tracker.handle({ method: 'report', pane: p.id, agent: 'claude', full: true, state }, p.id)

beforeEach(() => {
    Object.assign(settings(), { showLogos: false, decorateTabs: false })
    app.tabs = []
    app.activeTab = null
})

/** Two panes with their own icon and color in one split tab */
async function openSplit (): Promise<{ top: any, a: any, b: any }> {
    const [a, b] = [await openLocal(), await openLocal()]
    const top = Object.assign(new SplitTabComponent(), { tabs: [a.terminal, b.terminal], focused: a.terminal })
    Object.assign(a.terminal, { icon: 'icon-a', color: '#aaa', topmostParent: top })
    Object.assign(b.terminal, { icon: 'icon-b', color: '#bbb', topmostParent: top })
    app.tabs = [top]
    return { top, a, b }
}

const look = (p: any): string[] => [p.terminal.icon, p.terminal.color]

describe('tab decoration', () => {
    it('is off by default and leaves later changes by the user alone', async () => {
        const { a, b } = await openSplit()
        await report(a, 'working')
        assert.deepEqual([look(a), look(b)], [['icon-a', '#aaa'], ['icon-b', '#bbb']])
        Object.assign(a.terminal, { icon: 'mine', color: '#123' })
        await report(a, 'blocked')
        assert.deepEqual(look(a), ['mine', '#123'])
    })

    it('restores every pane when switched off', async () => {
        const { a, b } = await openSplit()
        Object.assign(settings(), { showLogos: true, decorateTabs: true })
        await report(a, 'working')
        assert.match(a.terminal.icon, /^<svg/)
        assert.deepEqual([a.terminal.color, b.terminal.color], ['#d29922', '#d29922'])
        settings().decorateTabs = false
        config.changed$.next()
        assert.deepEqual([a.terminal.color, b.terminal.color], ['#aaa', '#bbb'])
        assert.match(a.terminal.icon, /^<svg/)
        settings().showLogos = false
        config.changed$.next()
        assert.deepEqual([look(a), look(b)], [['icon-a', '#aaa'], ['icon-b', '#bbb']])
        a.terminal.icon = 'mine'
        await report(a, 'blocked')
        assert.equal(a.terminal.icon, 'mine')
    })

    it('restores every pane when the agent exits', async () => {
        const { a, b } = await openSplit()
        Object.assign(settings(), { showLogos: true, decorateTabs: true })
        await report(a, 'blocked')
        await report(a, 'end')
        assert.deepEqual([look(a), look(b)], [['icon-a', '#aaa'], ['icon-b', '#bbb']])
    })

    it('counts only the focused pane of a split as seen', async () => {
        const { top, a, b } = await openSplit()
        app.activeTab = top
        for (const p of [a, b]) {
            await report(p, 'working')
            await report(p, 'idle')
        }
        const [pa, pb] = [a, b].map(p => tracker.panes.get(p.terminal))
        assert.deepEqual([pa.state, pb.state], ['idle', 'done'])
        top.focused = b.terminal
        tracker.seen(pb)
        assert.equal(pb.state, 'idle')
    })
})
