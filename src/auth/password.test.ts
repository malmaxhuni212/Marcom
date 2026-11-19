import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createGoogleOAuthState,
  verifyGoogleOAuthState,
} from './google';
import {
  deriveUsernameCandidate,
  hashPassword,
  hashUserPassword,
  normalizeUsername,
  PASSWORD_MAX_LENGTH,
  validateEmail,
  validatePassword,
  validateUserPassword,
  validateUsername,
  verifyPassword,
} from './password';

test('normalizes and validates a shared pilot username', () => {
  assert.equal(normalizeUsername('  MARCOM.Pilot  '), 'marcom.pilot');
  assert.equal(validateUsername('  MARCOM.Pilot  '), 'marcom.pilot');
  assert.throws(() => validateUsername('pilot user'), /lowercase letters/);
});

test('enforces password length without changing password content', () => {
  assert.throws(() => validatePassword('too-short'), /between 16 and 128/);
  assert.throws(() => validatePassword('x'.repeat(PASSWORD_MAX_LENGTH + 1)), /between 16 and 128/);
  assert.doesNotThrow(() => validatePassword('correct horse battery staple'));
});

test('hashes and verifies a password with a unique salt', async () => {
  const password = 'correct horse battery staple';
  const first = await hashPassword(password);
  const second = await hashPassword(password);

  assert.notEqual(first, second);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword('incorrect horse battery staple', first), false);
});

test('rejects malformed or unsupported password hashes', async () => {
  assert.equal(await verifyPassword('correct horse battery staple', 'not-a-password-hash'), false);
  assert.equal(
    await verifyPassword(
      'correct horse battery staple',
      'scrypt$v=1$N=16384,r=8,p=1$c2FsdA$aGFzaA',
    ),
    false,
  );
});

test('validates and hashes individual user passwords (8-64 chars, 1 uppercase & 1 number) and emails', async () => {
  assert.throws(() => validateUserPassword('Short7!'), /at least 8 characters/);
  assert.throws(() => validateUserPassword('lowercase123'), /uppercase letter and one number/);
  assert.throws(() => validateUserPassword('NoNumbersHere'), /uppercase letter and one number/);
  assert.throws(() => validateUserPassword(`A1${'a'.repeat(63)}`), /not exceed 64 characters/);
  assert.doesNotThrow(() => validateUserPassword('Marcom12'));
  const hash = await hashUserPassword('Marcom2026');
  assert.equal(await verifyPassword('Marcom2026', hash), true);

  assert.equal(validateEmail('  Alex.Morgan@Example.COM '), 'alex.morgan@example.com');
  assert.throws(() => validateEmail('invalid-email'), /valid email/);
  assert.equal(deriveUsernameCandidate('Alex.Morgan@Example.COM'), 'alex.morgan');
});

test('signs and verifies Google OAuth state tokens with expiry protection', () => {
  const secret = 'test-google-state-secret-with-at-least-32-bytes';
  const now = 1_700_000_000_000;
  const state = createGoogleOAuthState(
    { returnOrigin: 'http://127.0.0.1:3000', returnTo: '/prospects' },
    secret,
    now,
  );

  const verified = verifyGoogleOAuthState(state, secret, now + 5_000);
  assert.equal(verified.valid, true);
  assert.equal(verified.returnOrigin, 'http://127.0.0.1:3000');
  assert.equal(verified.returnTo, '/prospects');

  const expired = verifyGoogleOAuthState(state, secret, now + 15 * 60 * 1000);
  assert.equal(expired.valid, false);

  const tampered = verifyGoogleOAuthState(`${state}x`, secret, now + 1_000);
  assert.equal(tampered.valid, false);
});
