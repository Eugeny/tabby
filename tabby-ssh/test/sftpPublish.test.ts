import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { posix as posixPath } from 'node:path'
import { overwriteWithUpload, publishUpload } from '../src/session/sftpPublish.ts'

const TEMP = '/dir/.tabby-upload-1'
const BACKUP = '/dir/.tabby-backup-1'
const DEST = '/dir/file'

/** A server that, like OpenSSH, refuses to rename over an existing file */
function fakeServer (files: Record<string, string>, directories: string[] = []) {
    const renames: string[] = []
    const server = {
        files: new Map(Object.entries(files)),
        renames,
        /** Called before each rename with its 1-based number; may throw, or return 'lose-reply' */
        onRename: (_n: number): 'lose-reply'|undefined => undefined,
        async rename (from: string, to: string): Promise<void> {
            renames.push(`${from} -> ${to}`)
            const outcome = server.onRename(renames.length)
            if (!server.files.has(from)) {
                throw new Error('NoSuchFile')
            }
            if (server.files.has(to) || directories.includes(to)) {
                throw new Error('Failure')
            }
            server.files.set(to, server.files.get(from)!)
            server.files.delete(from)
            if (outcome === 'lose-reply') {
                throw new Error('Timeout')
            }
        },
        async stat (path: string): Promise<{ isDirectory: boolean }> {
            if (directories.includes(path)) {
                return { isDirectory: true }
            }
            if (!server.files.has(path)) {
                throw new Error('NoSuchFile')
            }
            return { isDirectory: false }
        },
        async readdir (path: string): Promise<{ name: string }[]> {
            return [...server.files.keys(), ...directories]
                .filter(x => posixPath.dirname(x) === path)
                .map(x => ({ name: posixPath.basename(x) }))
        },
        async unlink (path: string): Promise<void> {
            server.files.delete(path)
        },
    }
    return server
}

describe('publishUpload', () => {
    it('renames straight into place when nothing is in the way', async () => {
        const server = fakeServer({ [TEMP]: 'new' })
        await publishUpload(server, TEMP, DEST, BACKUP)
        assert.deepEqual([...server.files], [[DEST, 'new']])
    })

    it('replaces an existing file and removes the backup', async () => {
        const server = fakeServer({ [DEST]: 'old', [TEMP]: 'new' })
        await publishUpload(server, TEMP, DEST, BACKUP)
        assert.deepEqual([...server.files], [[DEST, 'new']])
    })

    it('restores the original when the replacement cannot be moved into place', async () => {
        const server = fakeServer({ [DEST]: 'old', [TEMP]: 'new' })
        server.onRename = n => {
            if (n === 3) {
                throw new Error('PermissionDenied')
            }
            return undefined
        }
        await assert.rejects(publishUpload(server, TEMP, DEST, BACKUP), /original was restored.*\.tabby-upload-1/)
        assert.equal(server.files.get(DEST), 'old')
        assert.equal(server.files.get(TEMP), 'new')
        assert.equal(server.files.has(BACKUP), false)
    })

    it('keeps both the original and the upload when restoring fails too', async () => {
        const server = fakeServer({ [DEST]: 'old', [TEMP]: 'new' })
        server.onRename = n => {
            if (n >= 3) {
                throw new Error('PermissionDenied')
            }
            return undefined
        }
        await assert.rejects(publishUpload(server, TEMP, DEST, BACKUP), /replace or restore.*\.tabby-backup-1.*\.tabby-upload-1/)
        assert.equal(server.files.get(BACKUP), 'old')
        assert.equal(server.files.get(TEMP), 'new')
    })

    it('does nothing more when the first rename went through but its reply was lost', async () => {
        const server = fakeServer({ [TEMP]: 'new' })
        server.onRename = () => 'lose-reply'
        await assert.rejects(publishUpload(server, TEMP, DEST, BACKUP), /Could not publish/)
        assert.equal(server.renames.length, 1)
        assert.deepEqual([...server.files], [[DEST, 'new']])
    })

    it('keeps the backup when the replacing rename went through but its reply was lost', async () => {
        const server = fakeServer({ [DEST]: 'old', [TEMP]: 'new' })
        server.onRename = n => n === 3 ? 'lose-reply' : undefined
        await assert.rejects(publishUpload(server, TEMP, DEST, BACKUP), /Could not confirm replacement/)
        assert.equal(server.files.get(DEST), 'new')
        assert.equal(server.files.get(BACKUP), 'old')
    })

    it('leaves a directory at the destination alone', async () => {
        const server = fakeServer({ [TEMP]: 'new' }, [DEST])
        await assert.rejects(publishUpload(server, TEMP, DEST, BACKUP), /Could not publish/)
        assert.equal(server.renames.length, 1)
        assert.equal(server.files.get(TEMP), 'new')
    })

    it('does not touch the original when the connection is too broken to check', async () => {
        const server = fakeServer({ [DEST]: 'old', [TEMP]: 'new' })
        server.stat = async () => {
            throw new Error('Timeout')
        }
        await assert.rejects(publishUpload(server, TEMP, DEST, BACKUP), /Could not publish/)
        assert.equal(server.renames.length, 1)
        assert.equal(server.files.get(DEST), 'old')
    })
})

/** A server with inodes, so that several names can lead to the same file */
function fakeLinkServer () {
    const original = { data: 'old, and longer than the new contents' }
    const server = {
        original,
        files: new Map([[DEST, original], ['/dir/hardlink', original], [TEMP, { data: 'new contents' }]]),
        symlinks: new Map([['/dir/symlink', DEST], ['/dir/dangling', '/dir/missing']]),
        readOnly: false,
        /** Called before each write with its 1-based number; may throw */
        onWrite: (_n: number): void => undefined,
        opened: 0,
        resolve: (path: string) => server.symlinks.get(path) ?? path,
        async stat (path: string): Promise<unknown> {
            if (!server.files.has(server.resolve(path))) {
                throw new Error('NoSuchFile')
            }
            return {}
        },
        async readlink (path: string): Promise<string> {
            const target = server.symlinks.get(path)
            if (!target) {
                throw new Error('Failure')
            }
            return target
        },
        async unlink (path: string): Promise<void> {
            server.files.delete(path)
        },
        async openToRead (path: string) {
            let position = 0
            const { data } = server.files.get(path)!
            server.opened++
            return {
                read: async () => Buffer.from(data.slice(position, position += 5)),
                close: async () => { server.opened-- },
            }
        },
        async openToOverwrite (path: string) {
            if (server.readOnly) {
                throw new Error('PermissionDenied')
            }
            const file = server.files.get(server.resolve(path))!
            let writes = 0
            let closed = false
            file.data = ''
            server.opened++
            return {
                write: async (chunk: Uint8Array) => {
                    server.onWrite(++writes)
                    file.data += Buffer.from(chunk).toString()
                },
                close: async () => {
                    server.opened -= closed ? 0 : 1
                    closed = true
                },
            }
        },
    }
    return server
}

describe('overwriteWithUpload', () => {
    it('writes into the existing file, so that hard links keep sharing it', async () => {
        const server = fakeLinkServer()
        assert.equal(await overwriteWithUpload(server, TEMP, DEST), true)
        assert.equal(server.files.get(DEST), server.original)
        assert.equal(server.files.get('/dir/hardlink')!.data, 'new contents')
        assert.equal(server.files.has(TEMP), false)
        assert.equal(server.opened, 0)
    })

    it('writes to the target of a symlink and keeps the link', async () => {
        const server = fakeLinkServer()
        assert.equal(await overwriteWithUpload(server, TEMP, '/dir/symlink'), true)
        assert.equal(server.original.data, 'new contents')
        assert.equal(server.files.has('/dir/symlink'), false)
    })

    it('leaves a file that is read-only or gone to be replaced', async () => {
        const server = fakeLinkServer()
        assert.equal(await overwriteWithUpload(server, TEMP, '/dir/missing'), false)
        server.readOnly = true
        assert.equal(await overwriteWithUpload(server, TEMP, DEST), false)
        assert.match(server.original.data, /^old/)
        assert.equal(server.files.get(TEMP)!.data, 'new contents')
        assert.equal(server.opened, 0)
    })

    it('never has a symlink replaced when its target cannot be written', async () => {
        const server = fakeLinkServer()
        await assert.rejects(overwriteWithUpload(server, TEMP, '/dir/dangling'), /target of the link.*\.tabby-upload-1/)
        server.readOnly = true
        await assert.rejects(overwriteWithUpload(server, TEMP, '/dir/symlink'), /target of the link.*\.tabby-upload-1/)
        assert.match(server.original.data, /^old/)
        assert.equal(server.files.has(TEMP), true)
        assert.equal(server.opened, 0)
    })

    it('keeps the complete upload when writing stops halfway', async () => {
        const server = fakeLinkServer()
        server.onWrite = n => {
            if (n === 2) {
                throw new Error('Timeout')
            }
        }
        await assert.rejects(overwriteWithUpload(server, TEMP, DEST), /Could not write all of.*\.tabby-upload-1/)
        assert.equal(server.files.get(TEMP)!.data, 'new contents')
        assert.equal(server.opened, 0)
    })
})
