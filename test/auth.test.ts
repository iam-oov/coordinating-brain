import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  LOCKOUT_MS,
  MAX_FAILURES,
  consumeOAuthState,
  createDownloadToken,
  createOAuthState,
  createSession,
  deleteSession,
  getSession,
  recordFailure,
  retryAfterSeconds,
  useDownloadToken,
} from '../src/auth.ts';
import { isAllowedEmail, loadConfig } from '../src/config.ts';
import { fakeGoogle, makeRemoteApp, registerApp, testSetup } from './helpers.ts';

function setup() {
  const { db } = testSetup();
  registerApp(db, makeRemoteApp().app);
  return db;
}

test('the verifier accepts a valid Google ID token and normalizes the email', async () => {
  const g = await fakeGoogle();
  const token = await g.signIdToken({ sub: 'g-1', email: 'Ana@Example.TEST', name: 'Ana' });
  assert.deepEqual(await g.auth.verifier.verify(token), { sub: 'g-1', email: 'ana@example.test', name: 'Ana' });
});

test('the verifier rejects wrong audience, issuer, unverified email, expiry and nonce', async () => {
  const g = await fakeGoogle();
  const base = { sub: 'g-1', email: 'ana@example.test' };
  const bad = [
    await g.signIdToken({ ...base, audience: 'someone-else' }),
    await g.signIdToken({ ...base, issuer: 'https://evil.example' }),
    await g.signIdToken({ ...base, emailVerified: false }),
    await g.signIdToken({ ...base, expiresIn: '-1m' }),
    'not-a-jwt',
  ];
  for (const t of bad) await assert.rejects(g.auth.verifier.verify(t));
  const withNonce = await g.signIdToken({ ...base, nonce: 'n1' });
  await assert.rejects(g.auth.verifier.verify(withNonce, 'n2'));
  assert.equal((await g.auth.verifier.verify(withNonce, 'n1')).sub, 'g-1');
});

test('the verifier rejects a token signed by another key', async () => {
  const g = await fakeGoogle();
  const other = await fakeGoogle();
  const forged = await other.signIdToken({ sub: 'g-1', email: 'ana@example.test' });
  await assert.rejects(g.auth.verifier.verify(forged));
});

test('whitelist reads ALLOWED_EMAILS and falls back to ADMIN_EMAILS', () => {
  const fromAllowed = loadConfig({ ALLOWED_EMAILS: 'Owner@Example.TEST, second@example.test' } as NodeJS.ProcessEnv);
  assert.equal(isAllowedEmail(fromAllowed, 'owner@example.test'), true);
  assert.equal(isAllowedEmail(fromAllowed, 'SECOND@example.test'), true);
  assert.equal(isAllowedEmail(fromAllowed, 'other@example.test'), false);

  const fromLegacy = loadConfig({ ADMIN_EMAILS: 'legacy@example.test' } as NodeJS.ProcessEnv);
  assert.equal(isAllowedEmail(fromLegacy, 'legacy@example.test'), true);
  assert.equal(isAllowedEmail(fromLegacy, 'owner@example.test'), false);
});

test('sessions store normalized email and name, expire, and can be deleted', () => {
  const db = setup();
  const now = 2_000_000;
  const token = createSession(db, 'Owner@Example.test', 'Osvaldo', 1, now);
  assert.deepEqual(getSession(db, token, now + 1000), { email: 'owner@example.test', name: 'Osvaldo' });
  assert.equal(getSession(db, token, now + 2 * 24 * 60 * 60 * 1000), null);
  deleteSession(db, token);
  assert.equal(getSession(db, token, now + 1000), null);
});

test('download tokens work once per app slug and expire', () => {
  const db = setup();
  const now = 3_000_000;
  const tok = createDownloadToken(db, 'demo', now);
  assert.equal(useDownloadToken(db, tok, 'other', now + 1000), false);
  assert.equal(useDownloadToken(db, tok, 'demo', now + 1000), true);
  assert.equal(useDownloadToken(db, tok, 'demo', now + 2000), false);

  const expired = createDownloadToken(db, 'demo', now);
  assert.equal(useDownloadToken(db, expired, 'demo', now + 11 * 60 * 1000), false);
});

test(`after ${MAX_FAILURES} failures the IP waits until the window passes`, () => {
  const db = setup();
  const now = 1_000_000;
  for (let i = 0; i < MAX_FAILURES; i++) recordFailure(db, '1.1.1.1', now + i);
  assert.ok(retryAfterSeconds(db, '1.1.1.1', now + 10) > 0);
  assert.equal(retryAfterSeconds(db, '2.2.2.2', now + 10), 0);
  assert.equal(retryAfterSeconds(db, '1.1.1.1', now + MAX_FAILURES + LOCKOUT_MS + 1), 0);
});

test('an OAuth state works once, only from the browser that started it, and expires', () => {
  const db = setup();
  const now = 5_000_000;
  const a = createOAuthState(db, '/admin', now);
  assert.equal(consumeOAuthState(db, a.state, 'other-browser', now), null);
  assert.equal(consumeOAuthState(db, a.state, a.browserToken, now), null);

  const b = createOAuthState(db, '/admin', now);
  const ok = consumeOAuthState(db, b.state, b.browserToken, now + 1000);
  assert.deepEqual(ok, { verifier: b.verifier, nonce: b.nonce, next: '/admin' });
  assert.equal(consumeOAuthState(db, b.state, b.browserToken, now + 2000), null);

  const c = createOAuthState(db, '/admin', now);
  assert.equal(consumeOAuthState(db, c.state, c.browserToken, now + 11 * 60 * 1000), null);
});
