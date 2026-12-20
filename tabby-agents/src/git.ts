import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** A checkout: the worktree root, its git dir, the repository it belongs to and its branch */
export interface Repo { root: string, gitDir: string, name: string, branch: string }
export interface DiffStat { files: number, added: number, removed: number }
export interface FileChange { path: string, status: 'A'|'M'|'D'|'U', added: number, removed: number, staged?: boolean, untracked?: boolean }

/** Runs git; fails with git's own message. `diffExit` accepts exit code 1, which `diff --no-index` uses for "files differ" */
function git (cwd: string, args: string[], env?: Record<string, string>, diffExit = false): Promise<string> {
    return new Promise((resolve, reject) => execFile(
        // Background reads must not take index.lock, or the user's and agents' own git commands could fail
        'git', ['--no-optional-locks', ...args],
        { cwd, env: env && { ...process.env, ...env }, windowsHide: true, maxBuffer: 8 << 20 },
        (error, stdout, stderr) => !error || diffExit && error.code === 1
            ? resolve(stdout.trim())
            : reject(new Error(stderr.trim() || error.message)),
    ))
}

export async function findRepo (cwd: string): Promise<Repo|null> {
    try {
        const [root, gitDir, commonDir] = (await git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'])).split('\n')
        // Worktrees share the common dir of their repository (<repo>/.git)
        const common = path.resolve(cwd, commonDir)
        const name = path.basename(path.basename(common) === '.git' ? path.dirname(common) : root)
        const branch = await git(root, ['branch', '--show-current']).catch(() => '')
        return { root, gitDir, name, branch }
    } catch {
        return null
    }
}

/**
 * The working tree (tracked and untracked files, honoring .gitignore) as a tree id.
 * Works on a copy of the index, so the real index and files are never touched,
 * and the copied stat cache means only changed files get hashed.
 */
export async function snapshot (repo: Repo): Promise<string> {
    const index = path.join(os.tmpdir(), `tabby-agents-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.index`)
    try {
        await fs.promises.copyFile(path.join(repo.gitDir, 'index'), index).catch(() => null)
        await git(repo.root, ['add', '-A'], { GIT_INDEX_FILE: index })
        return await git(repo.root, ['write-tree'], { GIT_INDEX_FILE: index })
    } finally {
        fs.promises.unlink(index).catch(() => null)
    }
}

function numstat (out: string): Map<string, { added: number, removed: number }> {
    return new Map(out.split('\n').filter(Boolean).map(l => {
        const [added, removed, file] = l.split('\t')
        return [file, { added: parseInt(added) || 0, removed: parseInt(removed) || 0 }]
    }))
}

/** Changed files between two trees with their status and line counts (binary files count 0 lines) */
export async function fileChanges (repo: Repo, from: string, to: string): Promise<FileChange[]> {
    const [status, stats] = await Promise.all([
        git(repo.root, ['diff', '--no-renames', '--name-status', from, to]),
        git(repo.root, ['diff', '--no-renames', '--numstat', from, to]),
    ])
    const counts = numstat(stats)
    return status.split('\n').filter(Boolean).map(l => {
        const [code, file] = l.split('\t')
        return { path: file, status: code[0] as FileChange['status'], ...counts.get(file) ?? { added: 0, removed: 0 } }
    })
}

export function totals (files: FileChange[]): DiffStat {
    return files.reduce((s, f) => ({ files: s.files + 1, added: s.added + f.added, removed: s.removed + f.removed }), { files: 0, added: 0, removed: 0 })
}

export function filePatch (repo: Repo, from: string, to: string, file: string): Promise<string> {
    return git(repo.root, ['diff', '--no-color', '--no-renames', from, to, '--', file])
}

export function formatStat (s: DiffStat): string {
    return `${s.files} file${s.files === 1 ? '' : 's'}, +${s.added} −${s.removed}`
}

const STATUS: Record<string, FileChange['status']|undefined> = { M: 'M', T: 'M', A: 'A', D: 'D', U: 'U', '?': 'A' }

/** Staged and unstaged changes of the working tree, like a source control view */
export async function workingChanges (repo: Repo): Promise<{ branch: string, staged: FileChange[], changes: FileChange[] }> {
    const [out, unstagedCounts, stagedCounts] = await Promise.all([
        git(repo.root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', '--no-renames']),
        git(repo.root, ['diff', '--numstat', '--no-renames']),
        git(repo.root, ['diff', '--cached', '--numstat', '--no-renames']).catch(() => ''),
    ])
    const counts = [numstat(stagedCounts), numstat(unstagedCounts)]
    const staged: FileChange[] = []
    const changes: FileChange[] = []
    const [head, ...entries] = out.split('\0').filter(Boolean)
    // "## main...origin/main [ahead 1]", "## No commits yet on main" or "## HEAD (no branch)"
    const branch = /^## (?:No commits yet on )?([^.\s]+(?:\.(?!\.)[^.\s]*)*)/.exec(head)?.[1] ?? ''
    for (const entry of entries) {
        const [x, y, file] = [entry[0], entry[1], entry.slice(3)]
        const conflict = x === 'U' || y === 'U' || x + y === 'AA' || x + y === 'DD'
        const row = (code: string, isStaged: boolean): FileChange => ({
            path: file,
            status: conflict ? 'U' : STATUS[code] ?? 'M',
            staged: isStaged,
            untracked: code === '?',
            ...counts[isStaged ? 0 : 1].get(file) ?? { added: 0, removed: 0 },
        })
        if (conflict) {
            changes.push(row('U', false))
            continue
        }
        if (x !== ' ' && x !== '?') {
            staged.push(row(x, true))
        }
        if (y !== ' ') {
            changes.push(row(y, false))
        }
    }
    return { branch: branch === 'HEAD' ? '' : branch, staged, changes }
}

/** Diff of one working tree file: staged (index vs HEAD), unstaged (files vs index) or a new untracked file */
export function workingPatch (repo: Repo, f: FileChange): Promise<string> {
    if (f.untracked) {
        return git(repo.root, ['diff', '--no-color', '--no-index', '--', '/dev/null', f.path], undefined, true)
    }
    return git(repo.root, ['diff', '--no-color', '--no-renames', ...f.staged ? ['--cached'] : [], '--', f.path])
}

export async function stage (repo: Repo, files: string[]): Promise<void> {
    await git(repo.root, ['add', '-A', '--', ...files])
}

export async function unstage (repo: Repo, files: string[]): Promise<void> {
    // Before the first commit there is no HEAD to restore from
    await git(repo.root, ['restore', '--staged', '--', ...files])
        .catch(() => git(repo.root, ['rm', '-r', '-q', '--cached', '--', ...files]))
}

/** Restores tracked files to their staged (or committed) version and deletes untracked ones */
export async function discard (repo: Repo, files: FileChange[]): Promise<void> {
    const tracked = files.filter(f => !f.untracked).map(f => f.path)
    const untracked = files.filter(f => f.untracked).map(f => f.path)
    if (tracked.length) {
        await git(repo.root, ['restore', '--', ...tracked])
    }
    if (untracked.length) {
        await git(repo.root, ['clean', '-f', '-q', '--', ...untracked])
    }
}

/** Commits the staged changes, or everything when nothing is staged; returns the short commit id */
export async function commit (repo: Repo, message: string, all: boolean): Promise<string> {
    if (all) {
        await git(repo.root, ['add', '-A'])
    }
    await git(repo.root, ['commit', '-q', '-m', message])
    return git(repo.root, ['rev-parse', '--short', 'HEAD'])
}
