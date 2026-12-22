import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MANIFESTS, TITLE_GLYPH, agentIcon, findManifest, isAgentIcon, safeColor } from '../src/manifests.ts'
import { relevant } from '../src/watch.ts'

const claude = findManifest('claude')
const codex = findManifest('codex')

describe('manifests', () => {
    it('recognises Claude Code by title, screen and state lines', () => {
        assert.ok(claude.title!.test('✳ Fix flaky test'))
        assert.ok(claude.title!.test('⠋ Working'))
        assert.ok(!claude.title!.test('C:\\WINDOWS\\system32\\cmd.exe'))
        assert.ok(claude.screen!.test('  ? for shortcuts'))
        assert.ok(claude.working!.test('✻ Running tests… (esc to interrupt)'))
        assert.ok(claude.blocked!.test('│ Do you want to proceed? │'))
    })

    it('matches agent processes, including npm builds of Codex', () => {
        assert.ok(claude.process!.test('claude.exe'))
        assert.ok(codex.process!.test('codex-x86_64-pc-windows-msvc.exe'))
        assert.ok(codex.process!.test('codex'))
        assert.ok(!codex.process!.test('codexer'))
        assert.equal(new Set(MANIFESTS.map(m => m.id)).size, MANIFESTS.length)
    })

    it('strips a leading title glyph only', () => {
        assert.equal('✳ Fix bug'.replace(TITLE_GLYPH, ''), 'Fix bug')
        assert.equal('Fix bug'.replace(TITLE_GLYPH, ''), 'Fix bug')
    })
})

describe('agent icons', () => {
    it('recognises current and older logos but not other SVG icons', () => {
        assert.ok(isAgentIcon(agentIcon(claude, '#f00')))
        assert.ok(isAgentIcon('<svg viewBox="0 0 24 24" width="16" height="16" style="vertical-align:-3px"><g/></svg>'))
        assert.ok(!isAgentIcon('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 448 512"></svg>'))
        assert.ok(!isAgentIcon(null))
    })

    it('accepts only hex colors and rebuilds them', () => {
        assert.equal(safeColor('#F85149'), '#f85149')
        assert.equal(safeColor('#0f0'), '#0f0')
        assert.equal(safeColor('#11223344'), '#11223344')
        assert.equal(safeColor('red'), undefined)
        assert.equal(safeColor('#f00" onload="alert(1)'), undefined)
        assert.equal(safeColor('"/><img src=x onerror=alert(1)>'), undefined)
        assert.equal(safeColor(undefined), undefined)
    })

    it('never puts markup from a color or a foreign logo into the icon', () => {
        const evil = '"/><script>alert(1)</script><circle fill="'
        const icon = agentIcon(claude, evil)
        assert.ok(!icon.includes('<script'))
        assert.ok(!icon.includes('<circle cx="19"'))
        const forged = agentIcon({ ...claude, logo: '<image href="https://example.invalid/x"/>' }, '#f00')
        assert.ok(!forged.includes('example.invalid'))
        assert.ok(forged.includes(claude.logo))
        const unknown = agentIcon({ id: 'nope', name: 'nope', logo: '<script>alert(1)</script>' })
        assert.ok(!unknown.includes('<script'))
    })
})

describe('repo watcher filter', () => {
    it('ignores git internals except files that change the status', () => {
        assert.ok(relevant('src/app.ts'))
        assert.ok(relevant(null))
        assert.ok(relevant('.git/index'))
        assert.ok(relevant('.git\\HEAD'))
        assert.ok(relevant('.git/refs/heads/main'))
        assert.ok(!relevant('.git/objects/ab/cdef'))
        assert.ok(!relevant('.git/index.lock'))
        assert.ok(relevant('.github/workflows/ci.yml'))
    })
})
