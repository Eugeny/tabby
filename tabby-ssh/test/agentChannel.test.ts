import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Subject } from 'rxjs'

// Mock SSHAgentStream interface
interface MockAgentStream {
    data$: Subject<Uint8Array>
    write: (data: Uint8Array) => void
    close: () => void
}

function createMockAgent(): MockAgentStream {
    return {
        data$: new Subject<Uint8Array>(),
        write: () => {},
        close: () => {},
    }
}

function createMockChannel() {
    return {
        data$: new Subject<Uint8Array>(),
        eof$: new Subject<void>(),
        closed$: new Subject<void>(),
        write: async (_data: Uint8Array) => undefined,
        eof: async () => undefined,
        close: async () => undefined,
    }
}

test('agent channel closes agent and channel on remote EOF', { timeout: 5000 }, async () => {
    const channel = createMockChannel()
    const agent = createMockAgent()
    let agentClosed = false
    let channelClosed = false
    let channelEofSent = false

    const closeAgent = () => {
        if (agentClosed) {
            return
        }
        agentClosed = true
        agent.close()
    }

    // Wire up the same logic as in ssh.ts
    channel.data$.subscribe(data => agent.write(data))
    agent.data$.subscribe(
        data => channel.write(data),
        undefined,
        () => { channelClosed = true; channel.close() }
    )
    channel.closed$.subscribe(closeAgent)
    channel.eof$.subscribe(() => {
        closeAgent()
        channelEofSent = true
        channel.close()
    })

    // Simulate remote EOF
    channel.eof$.next()

    // Verify agent was closed
    assert.equal(agentClosed, true, 'Agent should be closed on channel EOF')

    // Verify channel.close() was called
    assert.equal(channelEofSent, true, 'Channel EOF handler should execute')
})

test('agent channel handles double-close guard on repeated EOF', { timeout: 5000 }, async () => {
    const channel = createMockChannel()
    const agent = createMockAgent()
    let agentClosed = false
    let closeAgentCallCount = 0

    const closeAgent = () => {
        if (agentClosed) {
            return
        }
        agentClosed = true
        closeAgentCallCount++
        agent.close()
    }

    // Wire up the same logic as in ssh.ts
    channel.data$.subscribe(data => agent.write(data))
    agent.data$.subscribe(
        data => channel.write(data),
        undefined,
        () => channel.close()
    )
    channel.closed$.subscribe(closeAgent)
    channel.eof$.subscribe(() => {
        closeAgent()
        channel.close()
    })

    // Simulate remote EOF twice (should not double-close)
    channel.eof$.next()
    channel.eof$.next()

    // Verify agent.close() was only called once
    assert.equal(closeAgentCallCount, 1, 'Agent close should only be called once due to double-close guard')
    assert.equal(agentClosed, true, 'Agent should be closed')
})

test('agent channel closes agent on channel closed', { timeout: 5000 }, async () => {
    const channel = createMockChannel()
    const agent = createMockAgent()
    let agentClosed = false

    const closeAgent = () => {
        if (agentClosed) {
            return
        }
        agentClosed = true
        agent.close()
    }

    // Wire up the same logic as in ssh.ts
    channel.data$.subscribe(data => agent.write(data))
    agent.data$.subscribe(
        data => channel.write(data),
        undefined,
        () => channel.close()
    )
    channel.closed$.subscribe(closeAgent)
    channel.eof$.subscribe(() => {
        closeAgent()
        channel.close()
    })

    // Simulate channel closed (not EOF)
    channel.closed$.next()

    // Verify agent was closed
    assert.equal(agentClosed, true, 'Agent should be closed on channel closed')
})

test('agent channel closes channel when agent stream ends', { timeout: 5000 }, async () => {
    const channel = createMockChannel()
    const agent = createMockAgent()
    let channelClosed = false
    let agentClosed = false

    const closeAgent = () => {
        if (agentClosed) {
            return
        }
        agentClosed = true
        agent.close()
    }

    // Wire up the same logic as in ssh.ts
    channel.data$.subscribe(data => agent.write(data))
    agent.data$.subscribe(
        data => channel.write(data),
        undefined,
        () => { channelClosed = true; channel.close() }
    )
    channel.closed$.subscribe(closeAgent)
    channel.eof$.subscribe(() => {
        closeAgent()
        channel.close()
    })

    // Simulate agent stream ending (complete)
    agent.data$.complete()

    // Verify channel was closed
    assert.equal(channelClosed, true, 'Channel should be closed when agent stream ends')
})