import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { explainNetworkError, parseNameStatus, parseNumstat, parseStatus } from '../src/git.ts'
import { parsePatch } from '../src/diff.ts'
import { letter, sameFile } from '../src/files.ts'

const none = new Map()

describe('parseStatus', () => {
    it('splits staged, unstaged, untracked and conflicted files', () => {
        const out = '## main...origin/main [ahead 1]\0M  staged.ts\0 M changed.ts\0MM both.ts\0?? new file.ts\0UU conflict.ts\0 D gone.ts\0'
        const { branch, staged, changes } = parseStatus(out, parseNumstat('3\t1\tstaged.ts\0'), none)
        assert.equal(branch, 'main')
        assert.deepEqual(staged.map(f => [f.path, f.status, f.added, f.removed]), [['staged.ts', 'M', 3, 1], ['both.ts', 'M', 0, 0]])
        assert.deepEqual(changes.map(f => [f.path, f.status, !!f.untracked]), [
            ['changed.ts', 'M', false], ['both.ts', 'M', false], ['new file.ts', 'A', true], ['conflict.ts', 'U', false], ['gone.ts', 'D', false],
        ])
    })

    it('reads the branch before the first commit and when detached', () => {
        assert.equal(parseStatus('## No commits yet on feat/x\0', none, none).branch, 'feat/x')
        assert.equal(parseStatus('## HEAD (no branch)\0', none, none).branch, '')
        assert.equal(parseStatus('## release/1.2...origin/release/1.2\0', none, none).branch, 'release/1.2')
    })

    it('reads the upstream and how far the branch is ahead and behind', () => {
        const both = parseStatus('## main...origin/main [ahead 2, behind 3]\0', none, none)
        assert.deepEqual([both.upstream, both.ahead, both.behind], ['origin/main', 2, 3])
        const synced = parseStatus('## release/1.2...origin/release/1.2\0', none, none)
        assert.deepEqual([synced.upstream, synced.ahead, synced.behind], ['origin/release/1.2', 0, 0])
        assert.deepEqual(parseStatus('## main\0', none, none).upstream, '')
        const gone = parseStatus('## main...origin/main [gone]\0', none, none)
        assert.deepEqual([gone.upstream, gone.ahead], ['', 0])
    })

    it('keeps leading spaces in file names', () => {
        assert.equal(parseStatus('## main\0 M  spaced.ts\0', none, none).changes[0].path, ' spaced.ts')
    })
})

describe('parseNumstat / parseNameStatus', () => {
    it('counts binary files as 0 and keeps unusual names intact', () => {
        const counts = parseNumstat('-\t-\timage.png\x005\t2\tnaïve\tname.ts\x00')
        assert.deepEqual(counts.get('image.png'), { added: 0, removed: 0 })
        assert.deepEqual(counts.get('naïve\tname.ts'), { added: 5, removed: 2 })
    })

    it('pairs statuses with paths and counts', () => {
        const files = parseNameStatus('A\0new.ts\0M\0src/app.ts\0D\0old.ts\0T\0link\0', parseNumstat('4\t1\tsrc/app.ts\0'))
        assert.deepEqual(files.map(f => [f.status, f.path, f.added]), [['A', 'new.ts', 0], ['M', 'src/app.ts', 4], ['D', 'old.ts', 0], ['M', 'link', 0]])
    })
})

describe('parsePatch', () => {
    const patch = [
        'diff --git a/a.ts b/a.ts', 'index 1..2 100644', '--- a/a.ts', '+++ b/a.ts',
        '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three', '\\ No newline at end of file',
        '@@ -10,1 +10,2 @@', ' ten', '+eleven',
    ].join('\n')

    it('numbers old and new lines across hunks and skips headers', () => {
        const { lines, truncated } = parsePatch(patch)
        assert.equal(truncated, false)
        assert.deepEqual(lines.map(l => [l.kind, l.oldNo, l.newNo, l.text]), [
            ['hunk', undefined, undefined, '@@ -1,3 +1,3 @@'],
            ['ctx', 1, 1, 'one'], ['del', 2, undefined, 'two'], ['add', undefined, 2, 'TWO'], ['ctx', 3, 3, 'three'],
            ['hunk', undefined, undefined, '@@ -10,1 +10,2 @@'],
            ['ctx', 10, 10, 'ten'], ['add', undefined, 11, 'eleven'],
        ])
    })

    it('strips CRLF and stops long diffs', () => {
        assert.equal(parsePatch('@@ -1 +1 @@\r\n+a\r\n').lines[1].text, 'a')
        const long = parsePatch('@@ -1 +1,9 @@\n' + '+x\n'.repeat(9), 5)
        assert.equal(long.lines.length, 5)
        assert.equal(long.truncated, true)
    })
})

describe('files', () => {
    it('uses VS Code letters and tells staged from unstaged copies', () => {
        assert.equal(letter({ path: 'a', status: 'A', added: 0, removed: 0, untracked: true }), 'U')
        assert.equal(letter({ path: 'a', status: 'U', added: 0, removed: 0 }), '!')
        const f = { path: 'a', status: 'M' as const, added: 0, removed: 0 }
        assert.equal(sameFile({ ...f, staged: true }, { ...f, staged: false }), false)
        assert.equal(sameFile({ ...f }, { ...f, staged: false }), true)
    })
})

describe('explainNetworkError', () => {
    it('explains a missing credential and leaves other errors alone', () => {
        assert.match(explainNetworkError("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), /credential helper/)
        assert.equal(explainNetworkError('! [rejected] main -> main (fetch first)'), '! [rejected] main -> main (fetch first)')
    })
})
