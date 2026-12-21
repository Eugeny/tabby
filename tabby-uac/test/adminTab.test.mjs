// Runs extras/UAC.exe the way Tabby runs it for a tab started as administrator, with Windows
// PowerShell inside, and checks what ends up on the tab's screen. Windows only. Build UAC.exe into
// extras/ first, as the "Build UAC helper" step of build.yml does. The test really elevates, so
// Windows asks for consent unless it is set to elevate without asking, as GitHub's runners are.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { release } from 'node:os'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = new URL('../../', import.meta.url)
const helper = fileURLToPath(new URL('extras/UAC.exe', repo))

// Bigger than the hidden console that the elevated side of UAC.exe runs in, 120x30 by default
const COLUMNS = 150
const ROWS = 40
const LONG_LINE = COLUMNS + 30

// UAC.exe quotes each argument but leaves quotes inside one alone, so the script has none
const SCRIPT = [
    `1..${ROWS + 10} | ForEach-Object { 'old line ' + $_ }`,
    'Clear-Host',
    // PowerShell draws the progress box from the third row down, over these
    `1..10 | ForEach-Object { '' }`,
    `'size ' + [Console]::WindowWidth + 'x' + [Console]::WindowHeight`,
    `'=' * ${LONG_LINE}`,
    `Write-Progress -Activity Installing -Status 'Step 18 of 40' -PercentComplete 45`,
    // markers split, so that only the output has them whole
    `'waiting ' + 'for x'`,
    `while ([Console]::ReadKey($true).KeyChar -ne 'x') { }`,
    `'got ' + 'x'`,
].join('; ')

// As tabby-local's session.ts and tabby-terminal's xtermFrontend.ts choose them
const build = process.platform === 'win32' ? parseInt(release().split('.')[2]) : 0
const bundledConPTY = build >= 19041

function screen (term) {
    const buffer = term.buffer.active
    const lines = []
    for (let y = 0; y < term.rows; y++) {
        lines.push(buffer.getLine(buffer.baseY + y).translateToString(true))
    }
    return lines
}

function sleep (ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor (condition, ms) {
    for (let waited = 0; !condition() && waited < ms; waited += 100) {
        await sleep(100)
    }
}

describe('UAC.exe in a tab started as administrator', { skip: process.platform !== 'win32' && 'Windows only', timeout: 120000 }, () => {
    let pty
    let exited = false
    let lines
    let wraparound

    before(async () => {
        assert.ok(existsSync(helper), `${helper} is missing`)
        const nodePty = createRequire(new URL('app/package.json', repo))('node-pty')
        const { Terminal } = createRequire(new URL('tabby-terminal/package.json', repo))('@xterm/xterm')

        const term = new Terminal({
            cols: COLUMNS,
            rows: ROWS,
            allowProposedApi: true,
            windowsPty: { backend: 'conpty', buildNumber: bundledConPTY ? 21376 : build },
        })
        const powershell = `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
        pty = nodePty.spawn(helper, [powershell, '-NoLogo', '-NoProfile', '-Command', SCRIPT], {
            name: 'xterm-256color',
            cols: COLUMNS,
            rows: ROWS,
            encoding: null,
            useConptyDll: bundledConPTY,
        })
        let output = ''
        pty.onData(data => {
            output += data.toString()
            term.write(data)
        })
        pty.onExit(() => {
            exited = true
        })
        // Like the tab, answer the ConPTY's cursor position requests, and send the size again after a second
        term.onData(data => exited || pty.write(data))
        setTimeout(() => exited || pty.resize(COLUMNS, ROWS), 1000)

        await waitFor(() => exited || output.includes('waiting for x'), 90000)
        if (exited || !output.includes('waiting for x')) {
            assert.fail(`PowerShell did not get to the end of the script:\n${screen(term).join('\n')}`)
        }
        await sleep(1000)
        await new Promise(resolve => term.write('', resolve))
        lines = screen(term)
        wraparound = term.modes.wraparoundMode
        // Let the script end, so that ending the tab below leaves no elevated shell behind
        exited || pty.write('x')
        await waitFor(() => exited || output.includes('got x'), 10000)
        await sleep(500)
    })

    after(() => {
        if (pty && !exited) {
            // The tab does not close when its shell exits: both UAC.exe processes stay, so end them
            try {
                execFileSync('taskkill', ['/F', '/T', '/PID', String(pty.pid)], { stdio: 'ignore' })
            } catch { }
            pty.kill()
        }
    })

    it('starts the shell at the size of the tab', () => {
        assert.equal(lines.find(line => line.startsWith('size ')), `size ${COLUMNS}x${ROWS}`)
    })

    it('lets Clear-Host clear the whole screen', () => {
        assert.deepEqual(lines.filter(line => line.includes('old line')), [])
    })

    it('keeps the terminal wrapping long lines', () => {
        assert.equal(wraparound, true, 'the terminal was told to stop wrapping (DECAWM off)')
        const y = lines.findIndex(line => line.startsWith('='))
        assert.deepEqual(lines.slice(y, y + 2), ['='.repeat(COLUMNS), '='.repeat(LONG_LINE - COLUMNS)])
    })

    it('shows the Write-Progress box', () => {
        const box = lines.slice(0, 10).join('\n')
        assert.match(box, /Installing/)
        assert.match(box, /Step 18 of 40/)
        assert.match(box, /\[o+ +\]/)
    })
})
