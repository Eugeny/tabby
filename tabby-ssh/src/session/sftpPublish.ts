import { posix as posixPath } from 'path'

/** The SFTP operations publishing needs - kept minimal so that it can be tested without a server */
export interface PublishTarget {
    rename: (oldPath: string, newPath: string) => Promise<void>
    stat: (path: string) => Promise<{ isDirectory: boolean }>
    readdir: (path: string) => Promise<{ name: string }[]>
    unlink: (path: string) => Promise<void>
}

/** The SFTP operations for writing into an existing file */
export interface OverwriteTarget {
    stat: (path: string) => Promise<unknown>
    readlink: (path: string) => Promise<string>
    unlink: (path: string) => Promise<void>
    openToRead: (path: string) => Promise<{ read: () => Promise<Uint8Array>, close: () => Promise<void> }>
    openToOverwrite: (path: string) => Promise<{ write: (chunk: Uint8Array) => Promise<void>, close: () => Promise<void> }>
}

/**
 * Copies a finished upload from `tempPath` into the existing file at `path`, so
 * that hard links, symlinks, the owner and the mode stay as they are.
 * Returns false, with nothing changed, if the file has to be replaced instead.
 */
export async function overwriteWithUpload (
    fs: OverwriteTarget,
    tempPath: string,
    path: string,
    warn: (...args: unknown[]) => void = () => null,
): Promise<boolean> {
    const source = await fs.openToRead(tempPath)
    try {
        const destination = await fs.stat(path).then(() => fs.openToOverwrite(path)).catch(async e => {
            // Replacing a file only needs write access to its directory, so that can
            // still work. A link must not be replaced with a file, though.
            if (await fs.readlink(path).then(() => true, () => false)) {
                throw new Error(`Could not write to the target of the link ${path}. Check ${tempPath} for the uploaded file. ${e}`)
            }
            return null
        })
        if (!destination) {
            return false
        }
        try {
            while (true) {
                const chunk = await source.read()
                if (!chunk.length) {
                    break
                }
                await destination.write(chunk)
            }
            await destination.close()
        } catch (e) {
            await destination.close().catch(() => null)
            throw new Error(`Could not write all of ${path}. Check ${tempPath} for the complete file. ${e}`)
        }
    } finally {
        await source.close().catch(() => null)
    }
    await fs.unlink(tempPath).catch(e => warn('Could not remove temporary upload', tempPath, e))
    return true
}

/**
 * Moves a finished upload from `tempPath` to `path` without ever deleting the
 * file already at `path` before its replacement is in place.
 * On failure, the error says where the original and the upload ended up.
 */
export async function publishUpload (
    fs: PublishTarget,
    tempPath: string,
    path: string,
    backupPath: string,
    warn: (...args: unknown[]) => void = () => null,
): Promise<void> {
    try {
        await fs.rename(tempPath, path)
        return
    } catch (e) {
        // Most servers (OpenSSH included) refuse to rename over an existing file.
        // Only go on if that is clearly what happened: the destination is a file and the
        // upload is still where it was. Anything else - a lost reply after a rename that
        // did go through, a directory in the way, a dead connection - stops here.
        const [existing, temp] = await Promise.all([
            fs.stat(path).catch(() => null),
            fs.stat(tempPath).catch(() => null),
        ])
        if (!existing || existing.isDirectory || !temp) {
            throw new Error(`Could not publish upload to ${path}. Check ${tempPath} for the uploaded file. ${e}`)
        }
    }

    try {
        await fs.rename(path, backupPath)
    } catch (e) {
        throw new Error(`Could not move ${path} aside, so it was not replaced. Check ${tempPath} for the upload (and ${backupPath} if ${path} is gone). ${e}`)
    }
    try {
        await fs.rename(tempPath, path)
    } catch (e) {
        // A second client may have created the destination, or the rename may have
        // succeeded before its reply was lost. Only restore the original when the
        // destination is known to be free; otherwise leave both recovery paths untouched.
        const entries = await fs.readdir(posixPath.dirname(path)).catch(() => null)
        if (entries && !entries.some(entry => entry.name === posixPath.basename(path))) {
            try {
                await fs.rename(backupPath, path)
            } catch (restoreError) {
                throw new Error(`Could not replace or restore ${path}. Check ${backupPath} for the original and ${tempPath} for the upload. ${e}; ${restoreError}`)
            }
            throw new Error(`Could not replace ${path}. The original was restored. Check ${tempPath} for the upload. ${e}`)
        }
        throw new Error(`Could not confirm replacement of ${path}. Check ${backupPath} for the original and ${tempPath} for the upload. ${e}`)
    }
    await fs.unlink(backupPath).catch(e => warn('Could not remove upload backup', backupPath, e))
}
