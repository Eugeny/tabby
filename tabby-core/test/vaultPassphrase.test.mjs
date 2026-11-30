import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

const vaultSource = readFileSync(new URL('../src/services/vault.service.ts', import.meta.url), 'utf8')

const start = vaultSource.indexOf('const PBKDF_ITERATIONS')
const end = vaultSource.indexOf('export const VAULT_SECRET_TYPE_FILE')
assert.ok(start >= 0 && end > start, 'could not locate vault crypto helpers in source')

const helpersPath = join(mkdtempSync(join(tmpdir(), 'tabby-11963-')), 'vault-crypto.ts')
const preamble = [
    'import * as crypto from "crypto"',
    'import { promisify } from "util"',
    'export interface StoredVault { version: number; contents: string; keySalt: string; iv: string }',
    'export interface Vault { config: any; secrets: any[] }',
    '',
].join('\n')
writeFileSync(helpersPath, preamble + vaultSource.slice(start, end) + '\nexport { deriveVaultKey, encryptVault, decryptVault }\n')

const cryptoHelpers = await import(pathToFileURL(helpersPath).href)

test('empty or missing passphrase is rejected before touching crypto', async () => {
    const salt = Buffer.alloc(8)
    for (const value of [undefined, null, '']) {
        await assert.rejects(
            (async () => cryptoHelpers.deriveVaultKey(value, salt))(),
            error => error instanceof Error
                && error.message === 'Vault unlock cancelled'
                && error.code !== 'ERR_INVALID_ARG_TYPE',
        )
    }
})

test('encrypt/decrypt still round-trips with a real passphrase', async () => {
    const vault = { config: { profiles: [{ id: 'local:demo' }] }, secrets: [] }
    const stored = await cryptoHelpers.encryptVault(vault, 'correct-horse')
    const decrypted = await cryptoHelpers.decryptVault(stored, 'correct-horse')
    assert.deepEqual(decrypted.config, vault.config)
})
