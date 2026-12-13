// Custom electron-builder mac sign hook (wired via `mac.sign` in electron-builder.yml).
//
// @electron/osx-sign signs every file that "looks binary" (.pak, .png, .nib, ...)
// and follows framework symlinks (Versions/Current, top-level links), so it ran
// ~800 sequential `codesign --timestamp` calls, each a round-trip to Apple's
// timestamp server. Only Mach-O files and bundle directories need their own
// signature; everything else is sealed by the enclosing bundle's CodeResources.
// This hook keeps osx-sign's behaviour but skips symlink-reached duplicates and
// non-Mach-O files.
const fs = require('fs')
const path = require('path')
const { signAsync } = require('@electron/osx-sign')

const MACHO_MAGICS = new Set([
    0xfeedface, 0xfeedfacf, // MH_MAGIC, MH_MAGIC_64
    0xcefaedfe, 0xcffaedfe, // MH_CIGAM, MH_CIGAM_64
    0xcafebabe, 0xbebafeca, // FAT_MAGIC, FAT_CIGAM (universal)
])

function isMachO (file) {
    const fd = fs.openSync(file, 'r')
    try {
        const buf = Buffer.alloc(4)
        return fs.readSync(fd, buf, 0, 4, 0) === 4 && MACHO_MAGICS.has(buf.readUInt32BE(0))
    } finally {
        fs.closeSync(fd)
    }
}

function makeIgnore (appPath, baseIgnore) {
    const appReal = fs.realpathSync(appPath)
    return file => {
        if (baseIgnore?.(file)) {
            return true
        }
        let stat, real
        try {
            stat = fs.statSync(file)
            real = fs.realpathSync(file)
        } catch {
            return false // let osx-sign report it
        }
        // Reached through a symlink: the canonical path is signed separately
        const lexical = path.join(appReal, path.relative(appPath, file))
        if (real !== lexical) {
            return true
        }
        // Bundles (.app/.framework) are directories and always get signed
        return stat.isFile() && !isMachO(file)
    }
}

async function sign (opts) {
    const baseIgnore = typeof opts.ignore === 'function' ? opts.ignore : undefined
    if (opts.ignore && !baseIgnore) {
        throw new Error('mac-sign hook expects opts.ignore to be a function')
    }
    await signAsync({
        ...opts,
        ignore: makeIgnore(opts.app, baseIgnore),
    })
}

exports.sign = sign
exports.makeIgnore = makeIgnore
