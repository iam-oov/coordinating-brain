import crypto from 'node:crypto';

import type { Db } from './db.ts';

export const MAX_FAILURES = 5;
export const LOCKOUT_MS = 15 * 60 * 1000;

export interface Session {
  email: string;
  name: string;
}

export function retryAfterSeconds(db: Db, ip: string, now = Date.now()): number {
  const rows = db
    .prepare('SELECT at FROM auth_failures WHERE ip = ? AND at > ? ORDER BY at ASC')
    .all(ip, now - LOCKOUT_MS) as { at: number }[];
  if (rows.length < MAX_FAILURES) return 0;
  const oldest = rows[rows.length - MAX_FAILURES].at;
  return Math.max(1, Math.ceil((oldest + LOCKOUT_MS - now) / 1000));
}

export function recordFailure(db: Db, ip: string, now = Date.now()): void {
  db.prepare('INSERT INTO auth_failures (ip, at) VALUES (?, ?)').run(ip, now);
  db.prepare('DELETE FROM auth_failures WHERE at < ?').run(now - 24 * 60 * 60 * 1000);
}

export function clearFailures(db: Db, ip: string): void {
  db.prepare('DELETE FROM auth_failures WHERE ip = ?').run(ip);
}

function newToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function sha256(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

export function createSession(
  db: Db,
  email: string,
  name: string,
  days: number,
  now = Date.now(),
): string {
  const token = newToken();
  db.prepare('INSERT INTO sessions (token_hash, email, name, expires_at) VALUES (?, ?, ?, ?)').run(
    sha256(token),
    email.trim().toLowerCase(),
    name.trim() || email.trim().toLowerCase(),
    now + days * 24 * 60 * 60 * 1000,
  );
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
  return token;
}

export function getSession(db: Db, token: string | undefined, now = Date.now()): Session | null {
  if (!token) return null;
  const row = db
    .prepare('SELECT email, name FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .get(sha256(token), now) as { email: string; name: string } | undefined;
  return row ? { email: row.email, name: row.name } : null;
}

export function deleteSession(db: Db, token: string | undefined): void {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

const OAUTH_STATE_MS = 10 * 60 * 1000;

export interface OAuthStart {
  state: string;
  verifier: string;
  nonce: string;
  browserToken: string;
}

export interface OAuthState {
  verifier: string;
  nonce: string;
  next: string;
}

export function createOAuthState(db: Db, next: string, now = Date.now()): OAuthStart {
  const start = { state: newToken(), verifier: newToken(), nonce: newToken(), browserToken: newToken() };
  db.prepare(
    `INSERT INTO oauth_states (state_hash, browser_hash, verifier, nonce, next, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(sha256(start.state), sha256(start.browserToken), start.verifier, start.nonce, next, now + OAUTH_STATE_MS);
  db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(now);
  return start;
}

export function consumeOAuthState(
  db: Db,
  state: string,
  browserToken: string | undefined,
  now = Date.now(),
): OAuthState | null {
  const hash = sha256(state);
  const row = db
    .prepare('SELECT browser_hash, verifier, nonce, next, expires_at FROM oauth_states WHERE state_hash = ?')
    .get(hash) as
    | { browser_hash: string; verifier: string; nonce: string; next: string; expires_at: number }
    | undefined;
  if (!row) return null;
  db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(hash);
  if (row.expires_at < now || !browserToken || sha256(browserToken) !== row.browser_hash) return null;
  return { verifier: row.verifier, nonce: row.nonce, next: row.next };
}

export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function createDownloadToken(db: Db, appSlug: string, now = Date.now()): string {
  const token = newToken();
  db.prepare('INSERT INTO download_tokens (token_hash, app_slug, expires_at) VALUES (?, ?, ?)').run(
    sha256(token),
    appSlug,
    now + 10 * 60 * 1000,
  );
  db.prepare('DELETE FROM download_tokens WHERE expires_at < ?').run(now);
  return token;
}

export function useDownloadToken(db: Db, token: string, appSlug: string, now = Date.now()): boolean {
  const hash = sha256(token);
  const row = db
    .prepare('SELECT 1 FROM download_tokens WHERE token_hash = ? AND app_slug = ? AND expires_at > ?')
    .get(hash, appSlug, now);
  if (!row) return false;
  db.prepare('DELETE FROM download_tokens WHERE token_hash = ?').run(hash);
  return true;
}
