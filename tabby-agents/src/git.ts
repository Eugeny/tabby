import { execFile } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

/** A checkout: the worktree root, its git dir, the repository it belongs to and its branch */
export interface Repo { root: string, gitDir: string, name: string, branch: string }
export interface DiffStat { files: number, added: number, removed: number }
export interface FileChange { path: string, status: 'A'|'M'|'D'|'U', added: number, removed: number, staged?: boolean, untracked?: boolean }
/** upstream is '' when the branch has none (or it was deleted); ahead/behind count commits against it */
export interface WorkingChanges { branch: string, upstream: string, ahead: number, behind: number, staged: FileChange[], changes: FileChange[] }
interface LineCount { added: number, removed: number }

interface GitOptions {
    env?: Record<string, string>
    /** Accept exit code 1, which `diff --no-index` uses for "files differ" */
    diffExit?: boolean
    /** Keep the output as is: NUL-separated output may start or end with significant spaces */
    raw?: boolean
    /** Milliseconds before git is killed (network commands) */
    timeout?: number
}

/** Runs git without a shell; fails with git's own message */
function git (cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
    return new Promise((resolve, reject) => execFile(
        // Background reads must not take index.lock, or the user's and agents' own git commands could fail
        'git', ['--no-optional-locks', ...args],
        { cwd, env: options.env && { ...process.env, ...options.env }, windowsHide: true, maxBuffer: 32 << 20, timeout: options.timeout },
        (error, stdout, stderr) => !error || options.diffExit && error.code === 1
            ? resolve(options.raw ? stdout : stdout.trim())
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
        await git(repo.root, ['add', '-A'], { env: { GIT_INDEX_FILE: index } })
        return await git(repo.root, ['write-tree'], { env: { GIT_INDEX_FILE: index } })
    } finally {
        fs.promises.unlink(index).catch(() => null)
    }
}

/** `diff --numstat -z` output: "added<TAB>removed<TAB>path<NUL>" per file, "-" counts for binary files */
export function parseNumstat (out: string): Map<string, LineCount> {
    const counts = new Map<string, LineCount>()
    for (const entry of out.split('\0')) {
        const [added, removed, ...file] = entry.split('\t')
        if (file.length) {
            counts.set(file.join('\t'), { added: parseInt(added) || 0, removed: parseInt(removed) || 0 })
        }
    }
    return counts
}

/** `diff --name-status -z` output: "<status><NUL><path><NUL>" per file */
export function parseNameStatus (out: string, counts: Map<string, LineCount>): FileChange[] {
    const parts = out.split('\0')
    const files: FileChange[] = []
    for (let i = 0; i + 1 < parts.length; i += 2) {
        if (parts[i]) {
            const status = parts[i].startsWith('T') ? 'M' : parts[i][0] as FileChange['status']
            files.push({ path: parts[i + 1], status, ...counts.get(parts[i + 1]) ?? { added: 0, removed: 0 } })
        }
    }
    return files
}

/** Changed files between two trees with their status and line counts (binary files count 0 lines) */
export async function fileChanges (repo: Repo, from: string, to: string): Promise<FileChange[]> {
    const [status, stats] = await Promise.all([
        git(repo.root, ['diff', '--no-renames', '-z', '--name-status', from, to], { raw: true }),
        git(repo.root, ['diff', '--no-renames', '-z', '--numstat', from, to], { raw: true }),
    ])
    return parseNameStatus(status, parseNumstat(stats))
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

const STATUS: Partial<Record<string, FileChange['status']>> = { M: 'M', T: 'M', A: 'A', D: 'D', U: 'U', '?': 'A' }

/**
 * `status --porcelain=v1 -z --branch` output: a "## <branch>..." header, then "XY <path>" entries
 * (X: index, Y: working tree). A file can appear in both lists when only part of it is staged.
 */
export function parseStatus (out: string, stagedCounts: Map<string, LineCount>, unstagedCounts: Map<string, LineCount>): WorkingChanges {
    const [head = '', ...entries] = out.split('\0').filter(Boolean)
    // "## main...origin/main [ahead 1, behind 2]", "## main...origin/main [gone]", "## No commits yet on main" or "## HEAD (no branch)"
    const header = head.slice(3).replace(/^No commits yet on /, '')
    const branch = header.split(/\.\.\.| /)[0]
    const gone = header.endsWith(' [gone]')
    const upstream = gone ? '' : /\.\.\.(\S+)/.exec(header)?.[1] ?? ''
    const count = (what: string) => upstream ? parseInt(new RegExp(`${what} (\\d+)`).exec(header)?.[1] ?? '0') : 0
    const staged: FileChange[] = []
    const changes: FileChange[] = []
    for (const entry of entries) {
        const [x, y, file] = [entry[0], entry[1], entry.slice(3)]
        const conflict = x === 'U' || y === 'U' || x + y === 'AA' || x + y === 'DD'
        const row = (code: string, isStaged: boolean): FileChange => ({
            path: file,
            status: conflict ? 'U' : STATUS[code] ?? 'M',
            staged: isStaged,
            untracked: code === '?',
            ...(isStaged ? stagedCounts : unstagedCounts).get(file) ?? { added: 0, removed: 0 },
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
    return { branch: branch === 'HEAD' ? '' : branch, upstream, ahead: count('ahead'), behind: count('behind'), staged, changes }
}

/** Staged and unstaged changes of the working tree, like a source control view */
export async function workingChanges (repo: Repo): Promise<WorkingChanges> {
    const [out, unstaged, staged] = await Promise.all([
        git(repo.root, ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all', '--no-renames'], { raw: true }),
        git(repo.root, ['diff', '--numstat', '-z', '--no-renames'], { raw: true }),
        // Fails before the first commit (no HEAD to compare the index with)
        git(repo.root, ['diff', '--cached', '--numstat', '-z', '--no-renames'], { raw: true }).catch(() => ''),
    ])
    return parseStatus(out, parseNumstat(staged), parseNumstat(unstaged))
}

/** Diff of one working tree file: staged (index vs HEAD), unstaged (files vs index) or a new untracked file */
export function workingPatch (repo: Repo, f: FileChange): Promise<string> {
    if (f.untracked) {
        return git(repo.root, ['diff', '--no-color', '--no-index', '--', '/dev/null', f.path], { diffExit: true })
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

/** The remote a branch without an upstream is published to: origin, or the only remote; null when there is none to choose */
export async function pushRemote (repo: Repo): Promise<string|null> {
    const remotes = (await git(repo.root, ['remote'])).split('\n').filter(Boolean)
    return remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null
}

/**
 * Network commands never prompt (no terminal to answer in): credentials must come from a helper or an SSH agent.
 * They fail with git's message instead, or after two minutes.
 */
const NETWORK: GitOptions = { env: { GIT_TERMINAL_PROMPT: '0' }, timeout: 120_000 }

/** git's message when it needed a password it was not allowed to ask for, explained with what to do */
export function explainNetworkError (message: string): string {
    if (/terminal prompts disabled|could not read (Username|Password)/i.test(message)) {
        return `${message}\nNo saved credentials for this remote, and Tabby cannot prompt for them. Save them once with a credential helper `
            + '(e.g. git config --global credential.helper libsecret, then one push from a terminal), or use an SSH remote.'
    }
    return message
}

function network (repo: Repo, args: string[]): Promise<string> {
    return git(repo.root, args, NETWORK).catch((e: Error) => {
        throw new Error(explainNetworkError(e.message))
    })
}

/** Pushes the current branch: to its upstream, or to `remote` setting it as the upstream (publish) */
export async function push (repo: Repo, remote?: string): Promise<void> {
    await network(repo, remote ? ['push', '-u', remote, `HEAD:refs/heads/${repo.branch}`] : ['push'])
}

/** Pulls from the upstream and pushes to it, like VS Code's Sync Changes; pull follows the user's pull.rebase / pull.ff config */
export async function sync (repo: Repo): Promise<void> {
    await network(repo, ['pull', '--no-edit'])
    await network(repo, ['push'])
}

/** Updates the remote-tracking branches, so the behind count is current */
export async function fetch (repo: Repo): Promise<void> {
    await network(repo, ['fetch', '--quiet'])
}
