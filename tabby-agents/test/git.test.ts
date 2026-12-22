import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { Repo, commit, discard, fileChanges, fetch, findRepo, push, pushRemote, snapshot, stage, sync, unstage, workingChanges } from '../src/git.ts'
import { watchRepo } from '../src/watch.ts'

let dir = ''
let repo: Repo
const write = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
}
const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' })

before(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-agents-test-')))
    run('init', '-q', '-b', 'main')
    run('config', 'user.name', 'test')
    run('config', 'user.email', 'test@example.invalid')
    run('config', 'core.autocrlf', 'false')
    write('app.ts', 'one\ntwo\n')
    write('old.txt', 'old\n')
    write('.gitignore', '*.log\n')
    run('add', '-A')
    run('commit', '-q', '-m', 'init')
    repo = (await findRepo(dir))!
})

after(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('git integration', () => {
    it('finds the repository and its branch', () => {
        assert.equal(repo.branch, 'main')
        assert.equal(repo.name, path.basename(dir))
    })

    it('measures one turn without touching the real index', async () => {
        write('app.ts', 'one\nTWO\n')
        run('add', 'app.ts')
        const indexBefore = fs.readFileSync(path.join(repo.gitDir, 'index'))
        const from = await snapshot(repo)
        write('app.ts', 'one\nTWO\nthree\n')
        write('naïve.ts', 'x\ny\n')
        write('debug.log', 'ignored\n')
        fs.rmSync(path.join(dir, 'old.txt'))
        const to = await snapshot(repo)
        assert.deepEqual(fs.readFileSync(path.join(repo.gitDir, 'index')), indexBefore)
        const files = await fileChanges(repo, from, to)
        assert.deepEqual(files.map(f => [f.status, f.path, f.added, f.removed]).sort(), [
            ['A', 'naïve.ts', 2, 0], ['D', 'old.txt', 0, 1], ['M', 'app.ts', 1, 0],
        ])
    })

    it('lists, stages, unstages, discards and commits', async () => {
        let status = await workingChanges(repo)
        assert.deepEqual(status.staged.map(f => f.path), ['app.ts'])
        assert.deepEqual(status.changes.map(f => [f.status, f.path, !!f.untracked]).sort(), [
            ['A', 'naïve.ts', true], ['D', 'old.txt', false], ['M', 'app.ts', false],
        ])

        await unstage(repo, ['app.ts'])
        assert.equal((await workingChanges(repo)).staged.length, 0)

        status = await workingChanges(repo)
        await discard(repo, status.changes.filter(f => f.path !== 'app.ts'))
        assert.ok(fs.existsSync(path.join(dir, 'old.txt')))
        assert.ok(!fs.existsSync(path.join(dir, 'naïve.ts')))

        await stage(repo, ['app.ts'])
        const id = await commit(repo, 'Update app', false)
        assert.match(id, /^[0-9a-f]{4,}$/)
        assert.equal(run('log', '-1', '--format=%s').trim(), 'Update app')

        write('more.ts', 'z\n')
        await commit(repo, 'Everything', true)
        status = await workingChanges(repo)
        assert.equal(status.staged.length + status.changes.length, 0)
    })

    it('publishes a branch, then pushes new commits to its upstream', async () => {
        assert.equal(await pushRemote(repo), null)
        const remote = path.join(dir, '..', `${path.basename(dir)}-remote.git`)
        execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
        try {
            run('remote', 'add', 'origin', remote)
            assert.equal(await pushRemote(repo), 'origin')
            assert.equal((await workingChanges(repo)).upstream, '')

            await push(repo, 'origin')
            let status = await workingChanges(repo)
            assert.deepEqual([status.upstream, status.ahead], ['origin/main', 0])

            write('pushed.ts', 'p\n')
            await commit(repo, 'To push', true)
            assert.equal((await workingChanges(repo)).ahead, 1)
            await push(repo)
            status = await workingChanges(repo)
            assert.equal(status.ahead, 0)
            assert.equal(execFileSync('git', ['log', '-1', '--format=%s', 'main'], { cwd: remote, encoding: 'utf8' }).trim(), 'To push')

            // Someone else pushes; a fetch shows it as incoming, and sync pulls it and pushes the local commit
            const other = `${remote}-clone`
            execFileSync('git', ['clone', '-q', '-b', 'main', remote, other])
            const inOther = (...args: string[]) => execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@example.invalid', ...args], { cwd: other })
            fs.writeFileSync(path.join(other, 'theirs.ts'), 't\n')
            inOther('add', '-A')
            inOther('commit', '-q', '-m', 'Theirs')
            inOther('push', '-q')
            fs.rmSync(other, { recursive: true, force: true })

            write('mine.ts', 'm\n')
            await commit(repo, 'Mine', true)
            await fetch(repo)
            status = await workingChanges(repo)
            assert.deepEqual([status.ahead, status.behind], [1, 1])
            run('config', 'pull.rebase', 'true')
            await sync(repo)
            status = await workingChanges(repo)
            assert.deepEqual([status.ahead, status.behind], [0, 0])
            assert.ok(fs.existsSync(path.join(dir, 'theirs.ts')))
            assert.equal(execFileSync('git', ['log', '-1', '--format=%s', 'main'], { cwd: remote, encoding: 'utf8' }).trim(), 'Mine')
        } finally {
            fs.rmSync(remote, { recursive: true, force: true })
            fs.rmSync(`${remote}-clone`, { recursive: true, force: true })
        }
    })

    it('reports file changes through the watcher, debounced', async () => {
        let calls = 0
        let failed: Error|null = null
        const stop = watchRepo(dir, repo.gitDir, () => calls++, e => { failed = e }, 100)
        try {
            await new Promise(r => setTimeout(r, 200))
            write('w1.ts', '1')
            write('w2.ts', '2')
            await new Promise(r => setTimeout(r, 600))
            assert.equal(failed, null)
            assert.equal(calls, 1)
        } finally {
            stop()
        }
    })
})
