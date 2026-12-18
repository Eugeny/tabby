import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ipcRenderer } from 'electron'
import { NEVER } from 'rxjs'
import { ElectronDockingService } from '../src/services/docking.service.ts'

function display (id: number, x: number) {
    const bounds = { x, y: 0, width: 1920, height: 1080 }
    return { id, bounds, workArea: bounds }
}

const left = display(2260295052, -1920)
const right = display(2796848221, 0)

function setUp (dockScreen: string|number) {
    const screen = {
        getAllDisplays: () => [right, left],
        getPrimaryDisplay: () => left,
        getCursorScreenPoint: mock.fn(() => right.bounds),
        getDisplayNearestPoint: (point: typeof right.bounds) => point === right.bounds ? right : left,
    }
    const appearance = { dock: 'top', dockScreen, dockSpace: 1, dockFill: 0.5 }
    const positions: number[] = []
    const hostWindow = {
        getWindow: () => ({ getMinimumSize: () => [0, 0] }),
        setAlwaysOnTop () { },
        setBounds: ({ x }) => positions.push(x),
    }
    const service = new (ElectronDockingService as any)(
        { screen, ipcRenderer }, { store: { appearance } }, {}, hostWindow,
        { displayMetricsChanged$: NEVER }, { isMainWindow: true },
    )
    async function dock () {
        service.dock()
        await setImmediate()
        return positions.pop()
    }
    return { screen, service, dock }
}

describe('ElectronDockingService', () => {
    it('resolves the primary display on every dock without consulting the cursor', async () => {
        const { dock, screen } = setUp('primary')
        assert.equal(await dock(), left.bounds.x)
        screen.getPrimaryDisplay = () => right
        screen.getCursorScreenPoint.mock.mockImplementation(() => left.bounds)
        assert.equal(await dock(), right.bounds.x)
        assert.equal(screen.getCursorScreenPoint.mock.callCount(), 0)
    })

    it('follows the cursor for current', async () => {
        const { dock, screen } = setUp('current')
        assert.equal(await dock(), right.bounds.x)
        screen.getCursorScreenPoint.mock.mockImplementation(() => left.bounds)
        assert.equal(await dock(), left.bounds.x)
    })

    it('keeps a large numeric ID pinned when the primary display changes', async () => {
        const { dock, screen } = setUp(left.id)
        assert.equal(await dock(), left.bounds.x)
        screen.getPrimaryDisplay = () => right
        assert.equal(await dock(), left.bounds.x)
    })

    for (const selection of [123, 'unknown']) {
        it(`falls back to the cursor for ${selection}`, async () => {
            assert.equal(await setUp(selection).dock(), right.bounds.x)
        })
    }

    it('numbers all displays in screen order, including the primary display', () => {
        const { service } = setUp('primary')
        assert.deepEqual(service.getScreens().map(({ id, name }) => [id, name]), [
            [left.id, 'Display 1'], [right.id, 'Display 2'],
        ])
    })
})
