/* eslint-disable @typescript-eslint/no-unused-vars */
import { Subject, Observable } from 'rxjs'
import { posix as posixPath } from 'path'
import * as crypto from 'crypto'
import { Injector } from '@angular/core'
import { FileDownload, FileUpload, Logger, LogService } from 'tabby-core'
import * as russh from 'russh'
import { OverwriteTarget, overwriteWithUpload, publishUpload } from './sftpPublish'

// SSH_FXF_EXCL in SFTP v3. russh accepts this flag but does not export it.
const OPEN_EXCLUSIVE = 0x20

type PublishStep = (tempPath: string, backupPath: string) => Promise<void>

export interface SFTPFile {
    name: string
    fullPath: string
    isDirectory: boolean
    isSymlink: boolean
    mode: number
    size: number
    modified: Date
}

export class SFTPFileHandle {
    position = 0

    constructor (
        private inner: russh.SFTPFile|null,
    ) { }

    async read (): Promise<Uint8Array> {
        if (!this.inner) {
            return Promise.resolve(new Uint8Array(0))
        }
        return this.inner.read(256 * 1024)
    }

    async write (chunk: Uint8Array): Promise<void> {
        if (!this.inner) {
            throw new Error('File handle is closed')
        }
        await this.inner.writeAll(chunk)
    }

    async close (): Promise<void> {
        await this.inner?.shutdown()
        this.inner = null
    }
}

export class SFTPSession {
    get closed$ (): Observable<void> { return this.closed }
    private closed = new Subject<void>()
    private logger: Logger
    private uploads = new Map<string, Promise<void>>()

    constructor (private sftp: russh.SFTP, injector: Injector) {
        this.logger = injector.get(LogService).create('sftp')
        sftp.closed$.subscribe(() => {
            this.closed.next()
            this.closed.complete()
        })
    }

    async readdir (p: string): Promise<SFTPFile[]> {
        this.logger.debug('readdir', p)
        const entries = await this.sftp.readDirectory(p)
        return entries.map(entry => this._makeFile(
            posixPath.join(p, entry.name), entry,
        ))
    }

    readlink (p: string): Promise<string> {
        this.logger.debug('readlink', p)
        return this.sftp.readlink(p)
    }

    async stat (p: string): Promise<SFTPFile> {
        this.logger.debug('stat', p)
        const stats = await this.sftp.stat(p)
        return {
            name: posixPath.basename(p),
            fullPath: p,
            isDirectory: stats.type === russh.SFTPFileType.Directory,
            isSymlink: stats.type === russh.SFTPFileType.Symlink,
            mode: stats.permissions ?? 0,
            size: stats.size,
            modified: new Date((stats.mtime ?? 0) * 1000),
        }
    }

    async open (p: string, mode: number): Promise<SFTPFileHandle> {
        this.logger.debug('open', p, mode)
        const handle = await this.sftp.open(p, mode)
        return new SFTPFileHandle(handle)
    }

    async rmdir (p: string): Promise<void> {
        await this.sftp.removeDirectory(p)
    }

    async mkdir (p: string): Promise<void> {
        await this.sftp.createDirectory(p)
    }

    async rename (oldPath: string, newPath: string): Promise<void> {
        this.logger.debug('rename', oldPath, newPath)
        await this.sftp.rename(oldPath, newPath)
    }

    async unlink (p: string): Promise<void> {
        await this.sftp.removeFile(p)
    }

    async chmod (p: string, mode: string|number): Promise<void> {
        this.logger.debug('chmod', p, mode)
        await this.sftp.chmod(p, mode)
    }

    async upload (path: string, transfer: FileUpload): Promise<void> {
        await this.queueUpload(path, transfer, (tempPath, backupPath) => this.publish(tempPath, path, backupPath))
    }

    /**
     * Uploads new contents for an existing file. Unlike `upload`, this writes into
     * the file instead of replacing it, so links to it keep working.
     * `mode` is only used if the file can't be written to and is replaced after all.
     */
    async update (path: string, mode: number, transfer: FileUpload): Promise<void> {
        await this.queueUpload(path, transfer, async (tempPath, backupPath) => {
            const target: OverwriteTarget = {
                stat: p => this.stat(p),
                readlink: p => this.readlink(p),
                unlink: p => this.unlink(p),
                openToRead: p => this.open(p, russh.OPEN_READ),
                openToOverwrite: p => this.open(p, russh.OPEN_WRITE | russh.OPEN_CREATE | russh.OPEN_TRUNCATE),
            }
            if (!await overwriteWithUpload(target, tempPath, path, (...args) => this.logger.warn(...args))) {
                await this.chmod(tempPath, mode)
                await this.publish(tempPath, path, backupPath)
            }
        })
    }

    private async publish (tempPath: string, path: string, backupPath: string): Promise<void> {
        await publishUpload(this, tempPath, path, backupPath, (...args) => this.logger.warn(...args))
    }

    private async queueUpload (path: string, transfer: FileUpload, publish: PublishStep): Promise<void> {
        // Uploads to the same path run one after another, so that the last one started wins
        const key = posixPath.normalize(path)
        const previous = this.uploads.get(key) ?? Promise.resolve()
        const current = previous.catch(() => null).then(() => this.uploadNow(path, transfer, publish))
        this.uploads.set(key, current)
        try {
            await current
        } finally {
            if (this.uploads.get(key) === current) {
                this.uploads.delete(key)
            }
        }
    }

    private async uploadNow (path: string, transfer: FileUpload, publish: PublishStep): Promise<void> {
        this.logger.info('Uploading into', path)
        const directory = posixPath.dirname(path)
        const suffix = crypto.randomBytes(16).toString('hex')
        const tempPath = posixPath.join(directory, `.tabby-upload-${suffix}`)
        const backupPath = posixPath.join(directory, `.tabby-backup-${suffix}`)
        let handle: SFTPFileHandle | undefined = undefined
        let publishing = false
        try {
            handle = await this.open(tempPath, russh.OPEN_WRITE | russh.OPEN_CREATE | OPEN_EXCLUSIVE)
            while (true) {
                const chunk = await transfer.read()
                if (transfer.isCancelled()) {
                    throw new Error('Upload cancelled')
                }
                if (!chunk.length) {
                    break
                }
                await handle.write(chunk)
            }
            await handle.close()
            if (transfer.isCancelled()) {
                throw new Error('Upload cancelled')
            }
            publishing = true
            await publish(tempPath, backupPath)
            transfer.close()
        } catch (e) {
            if (handle && !publishing) {
                await handle.close().catch(() => null)
                await this.unlink(tempPath).catch(() => null)
            }
            transfer.setStatus(e instanceof Error ? e.message : String(e))
            transfer.cancel()
            throw e
        }
    }

    async download (path: string, transfer: FileDownload): Promise<void> {
        this.logger.info('Downloading', path)
        try {
            const handle = await this.open(path, russh.OPEN_READ)
            while (true) {
                const chunk = await handle.read()
                if (!chunk.length) {
                    break
                }
                await transfer.write(chunk)
            }
            transfer.close()
            handle.close()
        } catch (e) {
            transfer.setStatus(e instanceof Error ? e.message : String(e))
            transfer.cancel()
            throw e
        }
    }

    private _makeFile (p: string, entry: russh.SFTPDirectoryEntry): SFTPFile {
        return {
            fullPath: p,
            name: posixPath.basename(p),
            isDirectory: entry.metadata.type === russh.SFTPFileType.Directory,
            isSymlink: entry.metadata.type === russh.SFTPFileType.Symlink,
            mode: entry.metadata.permissions ?? 0,
            size: entry.metadata.size,
            modified: new Date((entry.metadata.mtime ?? 0) * 1000),
        }
    }
}
