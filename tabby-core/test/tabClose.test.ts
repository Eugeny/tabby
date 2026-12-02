import test from 'node:test'
import assert from 'node:assert/strict'
import { canCloseTabs, TabCloseContext } from '../src/tabClose'

test('a split shares its disconnect choice with later tabs only in the same close operation', async () => {
    let prompts = 0
    const remote = {
        async canClose (context?: TabCloseContext) {
            assert.ok(context)
            if (!context.disconnectAll) {
                prompts++
                await Promise.resolve()
                context.disconnectAll = true
            }
            return true
        },
    }
    const split = { canClose: (context?: TabCloseContext) => canCloseTabs([remote, remote], context) }

    assert.ok(await canCloseTabs([split, remote]))
    assert.equal(prompts, 1)
    assert.ok(await canCloseTabs([split]))
    assert.equal(prompts, 2)
})

test('a veto stops the close operation even after a disconnect-all choice', async () => {
    const consent = { disconnectAll: true }
    const veto = { canClose: async () => false }
    const skipped = { canClose: async () => assert.fail('checked a tab after cancellation') }
    assert.equal(await canCloseTabs([veto, skipped], consent), false)
})

test('a single tab gets its usual close prompt', async () => {
    assert.ok(await canCloseTabs([{
        async canClose (context?: TabCloseContext) {
            assert.equal(context, undefined)
            return true
        },
    }]))
})
