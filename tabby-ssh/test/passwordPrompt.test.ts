import assert from 'node:assert/strict'
import test from 'node:test'
import { isPasswordPrompt } from '../src/session/passwordPrompt.ts'

test('treats ordinary hidden password prompts as password prompts', () => {
    for (const prompt of [
        'Password: ',
        'user@host\'s password: ',
        '(user@host) Password: ',
        'Password for user@EXAMPLE.COM: ',
        'Enter password for otp@token.example.com: ',
    ]) {
        assert.equal(isPasswordPrompt({ prompt, echo: false }), true, prompt)
    }
})

test('does not treat one time code prompts as password prompts', () => {
    for (const prompt of [
        'One-time password: ',
        'One time password: ',
        'One-time password (OATH) for `user\': ',
        'OTP password: ',
        'Password (OTP): ',
        'TOTP password: ',
        'Verification code or password: ',
        'Token password: ',
        '2FA password: ',
        'Two-factor password: ',
        'MFA password: ',
        'Passcode or password: ',
        'Authenticator password: ',
    ]) {
        assert.equal(isPasswordPrompt({ prompt, echo: false }), false, prompt)
    }
})

test('does not treat echoed or unrelated prompts as password prompts', () => {
    assert.equal(isPasswordPrompt({ prompt: 'Password: ', echo: true }), false)
    assert.equal(isPasswordPrompt({ prompt: 'Verification code: ', echo: false }), false)
})
