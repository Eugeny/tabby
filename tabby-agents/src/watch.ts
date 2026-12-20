import * as fs from 'fs'
import * as path from 'path'

/** Inside the git dir only these mean the status changed (staging, commits, checkouts, merges) */
const GIT_FILES = /^(index|HEAD|MERGE_HEAD|ORIG_HEAD|refs[\\/].*)$/

/** Whether a changed path (relative to the worktree root) can change `git status` */
export function relevant (file: string|null): boolean {
    if (!file) {
        return true
    }
    const inGit = /^\.git[\\/]/.exec(file)
    return !inGit || GIT_FILES.test(file.slice(inGit[0].length))
}

/**
 * Calls `onChange` once a burst of file changes in a worktree settles, instead of polling `git status`.
 * Returns a function that stops watching. If the OS refuses (e.g. too many inotify watches on Linux),
 * `onError` is called and the caller's slow fallback poll takes over.
 */
export function watchRepo (root: string, gitDir: string, onChange: () => void, onError: (e: Error) => void, delay = 300): () => void {
    let timer: ReturnType<typeof setTimeout>|undefined = undefined
    const watchers: fs.FSWatcher[] = []
    const changed = (file: string|null) => {
        if (relevant(file)) {
            clearTimeout(timer)
            timer = setTimeout(onChange, delay)
        }
    }
    const stop = () => {
        clearTimeout(timer)
        watchers.forEach(w => w.close())
    }
    try {
        watchers.push(fs.watch(root, { recursive: true }, (_, file) => changed(file?.toString() ?? null)))
        // A linked worktree keeps its index and HEAD outside the worktree
        if (path.relative(root, gitDir).startsWith('..')) {
            watchers.push(fs.watch(gitDir, (_, file) => changed(file ? `.git/${file.toString()}` : null)))
        }
        watchers.forEach(w => w.on('error', e => {
            stop()
            onError(e)
        }))
    } catch (e: any) {
        stop()
        onError(e)
    }
    return stop
}
