import type { AgentKind, AgyConfig, Config } from './config.ts';
import {
  MAX_AGY_TIMEOUT_MINUTES,
  MAX_MAX_ATTEMPTS,
  MIN_AGY_TIMEOUT_MINUTES,
  MIN_MAX_ATTEMPTS,
  allowedAgyModels,
  allowedClaudeModels,
  allowedGeminiLiveModels,
  allowedGeminiVoices,
} from './config.ts';
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { validateRequestText } from './worker/moderation.ts';

export interface App {
  slug: string;
  name: string;
  repoUrl: string;
  branch: string;
  appDir?: string;
  allowedPaths: string[];
  protectedPaths: string[];
  prepareCmd: string;
  testCmd: string;
  buildCmd: string;
  apkPath: string;
  favorite?: boolean;
}

export type RequestStatus = 'issue' | 'approved' | 'running' | 'built' | 'failed' | 'discarded';

export type RequestKind = 'change' | 'revert' | 'sync_build';

export interface Request {
  id: number;
  appSlug: string;
  authorEmail: string | null;
  authorName: string | null;
  kind: RequestKind;
  text: string;
  revertSha: string | null;
  pushedSha: string | null;
  issueNumber: number | null;
  issueUrl: string | null;
  forced: boolean;
  status: RequestStatus;
  reason: string | null;
  log: string;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface Build {
  id: number;
  requestId: number;
  appSlug: string;
  versionCode: number;
  apkFile: string;
  commitSha: string;
  createdAt: number;
}

type AppRow = {
  slug: string;
  name: string;
  repo_url: string;
  branch: string;
  app_dir: string;
  allowed_paths: string;
  protected_paths: string;
  prepare_cmd: string;
  test_cmd: string;
  build_cmd: string;
  apk_path: string;
  favorite: number;
};

function toApp(r: AppRow): App {
  return {
    slug: r.slug,
    name: r.name,
    repoUrl: r.repo_url,
    branch: r.branch,
    appDir: r.app_dir || '',
    allowedPaths: JSON.parse(r.allowed_paths) as string[],
    protectedPaths: JSON.parse(r.protected_paths) as string[],
    prepareCmd: r.prepare_cmd,
    testCmd: r.test_cmd,
    buildCmd: r.build_cmd,
    apkPath: r.apk_path,
    favorite: r.favorite === 1,
  };
}

export function upsertApp(db: Db, app: App, now = Date.now()): void {
  const appDir = (app.appDir ?? '').replace(/^\/+|\/+$/g, '');
  db.prepare(
    `INSERT INTO apps (slug, name, repo_url, branch, app_dir, allowed_paths, protected_paths, prepare_cmd, test_cmd, build_cmd, apk_path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(slug) DO UPDATE SET name = excluded.name, repo_url = excluded.repo_url,
       branch = excluded.branch, app_dir = excluded.app_dir, allowed_paths = excluded.allowed_paths,
       protected_paths = excluded.protected_paths, prepare_cmd = excluded.prepare_cmd,
       test_cmd = excluded.test_cmd, build_cmd = excluded.build_cmd, apk_path = excluded.apk_path`,
  ).run(
    app.slug,
    app.name,
    app.repoUrl,
    app.branch,
    appDir,
    JSON.stringify(app.allowedPaths),
    JSON.stringify(app.protectedPaths),
    app.prepareCmd,
    app.testCmd,
    app.buildCmd,
    app.apkPath,
    now,
  );
}

export function getApp(db: Db, slug: string): App | null {
  const r = db.prepare('SELECT * FROM apps WHERE slug = ?').get(slug) as AppRow | undefined;
  return r ? toApp(r) : null;
}

export function listApps(db: Db): App[] {
  return (
    db
      .prepare(
        `SELECT a.* FROM apps a
         ORDER BY a.favorite DESC,
           (SELECT MAX(r.created_at) FROM requests r WHERE r.app_slug = a.slug) DESC,
           a.name`,
      )
      .all() as AppRow[]
  ).map(toApp);
}

export function setFavorite(db: Db, slug: string, favorite: boolean): boolean {
  const res = db.prepare('UPDATE apps SET favorite = ? WHERE slug = ?').run(favorite ? 1 : 0, slug);
  return res.changes === 1;
}

type RequestRow = {
  id: number;
  app_slug: string;
  author_email: string | null;
  author_name: string | null;
  kind: RequestKind;
  text: string;
  revert_sha: string | null;
  pushed_sha: string | null;
  issue_number: number | null;
  issue_url: string | null;
  forced: number;
  status: RequestStatus;
  reason: string | null;
  log: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
};

function toRequest(r: RequestRow): Request {
  return {
    id: r.id,
    appSlug: r.app_slug,
    authorEmail: r.author_email,
    authorName: r.author_name,
    kind: r.kind,
    text: r.text,
    revertSha: r.revert_sha,
    pushedSha: r.pushed_sha,
    issueNumber: r.issue_number,
    issueUrl: r.issue_url,
    forced: r.forced === 1,
    status: r.status,
    reason: r.reason,
    log: r.log,
    createdAt: r.created_at,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

export interface CreateRequestInput {
  appSlug: string;
  text: string;
  authorEmail?: string | null;
  authorName?: string | null;
  forced?: boolean;
  status?: 'issue' | 'approved';
  issueNumber?: number | null;
  issueUrl?: string | null;
}

export type CreateRequestResult = { ok: true; request: Request } | { ok: false; error: string };

export function createRequest(db: Db, input: CreateRequestInput, now = Date.now()): CreateRequestResult {
  const checked = validateRequestText(input.text);
  if (!checked.ok) return { ok: false, error: checked.error };
  const status = input.status ?? 'approved';
  const res = db
    .prepare(
      `INSERT INTO requests (app_slug, author_email, author_name, text, forced, status, issue_number, issue_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.appSlug,
      input.authorEmail ?? null,
      input.authorName ?? null,
      checked.text,
      input.forced ? 1 : 0,
      status,
      input.issueNumber ?? null,
      input.issueUrl ?? null,
      now,
    );
  return { ok: true, request: getRequest(db, Number(res.lastInsertRowid))! };
}

export function createSyncBuildRequest(
  db: Db,
  input: { appSlug: string; sha: string; text: string },
  now = Date.now(),
): Request {
  const res = db
    .prepare(
      `INSERT INTO requests (app_slug, kind, text, pushed_sha, status, created_at)
       VALUES (?, 'sync_build', ?, ?, 'approved', ?)`,
    )
    .run(input.appSlug, input.text.slice(0, 500), input.sha, now);
  return getRequest(db, Number(res.lastInsertRowid))!;
}

export function hasBuildOrPendingSyncForSha(db: Db, appSlug: string, sha: string): boolean {
  const built = db.prepare('SELECT 1 FROM builds WHERE app_slug = ? AND commit_sha = ? LIMIT 1').get(appSlug, sha);
  if (built) return true;
  const queued = db
    .prepare(
      `SELECT 1 FROM requests
       WHERE app_slug = ? AND kind = 'sync_build' AND pushed_sha = ? AND status IN ('approved', 'running', 'built')
       LIMIT 1`,
    )
    .get(appSlug, sha);
  return Boolean(queued);
}

export function promoteIssueRequest(db: Db, id: number, opts?: { allowCore?: boolean }): boolean {
  const res = db
    .prepare(
      `UPDATE requests
       SET status = 'approved', forced = CASE WHEN ? = 1 THEN 1 ELSE forced END,
           reason = NULL, started_at = NULL, finished_at = NULL
       WHERE id = ? AND status = 'issue'`,
    )
    .run(opts?.allowCore ? 1 : 0, id);
  return res.changes === 1;
}

export function completeIssueRequestsForCommit(
  db: Db,
  appSlug: string,
  issueNumbers: number[],
  summary: string,
  now = Date.now(),
): number[] {
  if (!issueNumbers.length) return [];
  const completed: number[] = [];
  for (const issueNum of issueNumbers) {
    const rows = db
      .prepare(`SELECT id FROM requests WHERE app_slug = ? AND status = 'issue' AND issue_number = ?`)
      .all(appSlug, issueNum) as { id: number }[];
    for (const row of rows) {
      const res = db
        .prepare(`UPDATE requests SET status = 'built', reason = ?, finished_at = ? WHERE id = ? AND status = 'issue'`)
        .run(summary, now, row.id);
      if (res.changes === 1) completed.push(row.id);
    }
  }
  return completed;
}

export function createRevertRequest(db: Db, build: Build, now = Date.now()): Request {
  const res = db
    .prepare(
      `INSERT INTO requests (app_slug, kind, text, revert_sha, status, created_at)
       VALUES (?, 'revert', ?, ?, 'approved', ?)`,
    )
    .run(
      build.appSlug,
      `Revertir build v${build.versionCode} (${build.commitSha.slice(0, 7)})`,
      build.commitSha,
      now,
    );
  return getRequest(db, Number(res.lastInsertRowid))!;
}

export function getRequest(db: Db, id: number): Request | null {
  const r = db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as RequestRow | undefined;
  return r ? toRequest(r) : null;
}

export interface RequestFilter {
  appSlug?: string;
  statuses?: RequestStatus[];
  limit?: number;
  offset?: number;
}

function requestWhere(filter: RequestFilter): { sql: string; args: (string | number)[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (filter.appSlug !== undefined) {
    where.push('app_slug = ?');
    args.push(filter.appSlug);
  }
  if (filter.statuses?.length) {
    where.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
    args.push(...filter.statuses);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

export function listRequests(db: Db, filter: RequestFilter = {}): Request[] {
  const w = requestWhere(filter);
  const sql = `SELECT * FROM requests ${w.sql} ORDER BY id DESC LIMIT ? OFFSET ?`;
  return (db.prepare(sql).all(...w.args, filter.limit ?? 50, filter.offset ?? 0) as RequestRow[]).map(toRequest);
}

export function countRequests(db: Db, filter: RequestFilter = {}): number {
  const w = requestWhere(filter);
  return (db.prepare(`SELECT COUNT(*) AS n FROM requests ${w.sql}`).get(...w.args) as { n: number }).n;
}

export function forceRequest(db: Db, id: number, opts?: { notes?: string }): boolean {
  const cleanNotes = (opts?.notes ?? '').trim().slice(0, 600);
  const current = getRequest(db, id);
  if (!current || current.kind !== 'change') return false;
  if (current.status !== 'failed' && current.status !== 'discarded') return false;
  const nextText = cleanNotes ? `${current.text}\n\nComentarios extra: ${cleanNotes}` : current.text;
  const res = db
    .prepare(
      `UPDATE requests SET text = ?, status = 'approved', forced = 1, pushed_sha = NULL,
         reason = NULL, started_at = NULL, finished_at = NULL
       WHERE id = ? AND kind = 'change' AND status IN ('failed', 'discarded')`,
    )
    .run(nextText, id);
  return res.changes === 1;
}

export function retryRequestById(db: Db, id: number): boolean {
  const res = db
    .prepare(
      `UPDATE requests SET status = 'approved', reason = NULL, started_at = NULL, finished_at = NULL
       WHERE id = ? AND status IN ('failed', 'discarded')`,
    )
    .run(id);
  return res.changes === 1;
}

export const INTERRUPTED_REASON = 'Interrumpida por reinicio del servidor.';

export function discardRequestById(db: Db, id: number, reason: string, now = Date.now()): boolean {
  const res = db
    .prepare(
      `UPDATE requests SET status = 'discarded', reason = ?, finished_at = ?
       WHERE id = ? AND status IN ('issue', 'approved', 'running', 'failed')`,
    )
    .run(reason, now, id);
  return res.changes === 1;
}

export function recordPushedSha(db: Db, id: number, sha: string): void {
  db.prepare('UPDATE requests SET pushed_sha = ? WHERE id = ?').run(sha, id);
}

export function claimNextApproved(db: Db, now = Date.now()): Request | null {
  return tx(db, () => {
    const r = db
      .prepare(`SELECT id FROM requests WHERE status = 'approved' ORDER BY id LIMIT 1`)
      .get() as { id: number } | undefined;
    if (!r) return null;
    db.prepare(`UPDATE requests SET status = 'running', started_at = ? WHERE id = ?`).run(now, r.id);
    return getRequest(db, r.id);
  });
}

export function recoverStuckRequests(db: Db, now = Date.now()): { requeued: number; failed: number } {
  return tx(db, () => {
    const requeued = Number(
      db
        .prepare(`UPDATE requests SET status = 'approved', started_at = NULL WHERE status = 'running' AND pushed_sha IS NOT NULL`)
        .run().changes,
    );
    const interrupted = db
      .prepare(`SELECT id FROM requests WHERE status = 'running' AND pushed_sha IS NULL`)
      .all() as { id: number }[];
    for (const row of interrupted) {
      db.prepare(`UPDATE requests SET status = 'failed', reason = ?, finished_at = ? WHERE id = ? AND status = 'running'`).run(
        INTERRUPTED_REASON,
        now,
        row.id,
      );
      appendLog(db, row.id, `Terminado sin publicar: ${INTERRUPTED_REASON}`);
    }
    return { requeued, failed: interrupted.length };
  });
}

const MAX_LOG = 20_000;

export function appendLog(db: Db, id: number, line: string): void {
  const r = db.prepare('SELECT log FROM requests WHERE id = ?').get(id) as { log: string } | undefined;
  if (!r) return;
  let log = `${r.log}${new Date().toISOString()} ${line}\n`;
  if (log.length > MAX_LOG) log = `…\n${log.slice(-MAX_LOG)}`;
  db.prepare('UPDATE requests SET log = ? WHERE id = ?').run(log, id);
}

export function finishRequest(
  db: Db,
  id: number,
  status: 'built' | 'failed' | 'discarded',
  reason: string | null,
  now = Date.now(),
): boolean {
  const res = db
    .prepare(`UPDATE requests SET status = ?, reason = ?, finished_at = ? WHERE id = ? AND status IN ('running', 'approved')`)
    .run(status, reason, now, id);
  return res.changes === 1;
}

type BuildRow = {
  id: number;
  request_id: number;
  app_slug: string;
  version_code: number;
  apk_file: string;
  commit_sha: string;
  created_at: number;
};

function toBuild(r: BuildRow): Build {
  return {
    id: r.id,
    requestId: r.request_id,
    appSlug: r.app_slug,
    versionCode: r.version_code,
    apkFile: r.apk_file,
    commitSha: r.commit_sha,
    createdAt: r.created_at,
  };
}

export function addBuild(db: Db, b: Omit<Build, 'id' | 'createdAt'>, now = Date.now()): Build {
  const res = db
    .prepare(
      'INSERT INTO builds (request_id, app_slug, version_code, apk_file, commit_sha, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(b.requestId, b.appSlug, b.versionCode, b.apkFile, b.commitSha, now);
  return { ...b, id: Number(res.lastInsertRowid), createdAt: now };
}

export function importBuild(
  db: Db,
  b: Omit<Build, 'id' | 'createdAt' | 'requestId'>,
  now = Date.now(),
): Build {
  return tx(db, () => {
    const res = db
      .prepare(
        `INSERT INTO requests (app_slug, kind, text, status, reason, created_at, started_at, finished_at)
         VALUES (?, 'change', ?, 'built', ?, ?, ?, ?)`,
      )
      .run(b.appSlug, `Imported build v${b.versionCode}`, 'Built outside the worker.', now, now, now);
    return addBuild(db, { ...b, requestId: Number(res.lastInsertRowid) }, now);
  });
}

export function latestBuild(db: Db, appSlug: string): Build | null {
  const r = db.prepare('SELECT * FROM builds WHERE app_slug = ? ORDER BY id DESC LIMIT 1').get(appSlug) as
    | BuildRow
    | undefined;
  return r ? toBuild(r) : null;
}

export function getBuild(db: Db, id: number): Build | null {
  const r = db.prepare('SELECT * FROM builds WHERE id = ?').get(id) as BuildRow | undefined;
  return r ? toBuild(r) : null;
}

export function buildForRequest(db: Db, requestId: number): Build | null {
  const r = db.prepare('SELECT * FROM builds WHERE request_id = ? ORDER BY id DESC LIMIT 1').get(requestId) as
    | BuildRow
    | undefined;
  return r ? toBuild(r) : null;
}

export function listBuilds(db: Db, appSlug: string, limit = 20): Build[] {
  return (
    db.prepare('SELECT * FROM builds WHERE app_slug = ? ORDER BY id DESC LIMIT ?').all(appSlug, limit) as BuildRow[]
  ).map(toBuild);
}

export function maxVersionCode(db: Db, appSlug: string): number {
  const r = db.prepare('SELECT MAX(version_code) AS v FROM builds WHERE app_slug = ?').get(appSlug) as {
    v: number | null;
  };
  return r.v ?? 0;
}

export interface BrainSettings {
  agent: AgentKind;
  claudeModel: string;
  claudeMaxBudgetUsd: number;
  agyModel: string;
  agyEffort: AgyConfig['effort'];
  agyTimeoutMinutes: number;
  maxAttempts: number;
  monthlyBudgetUsd: number;
  ringOnBuilt: boolean;
  ringOnFail: boolean;
  geminiLiveModel: string;
  geminiVoice: string;
}

export interface AppSettingsOverride {
  agent?: AgentKind | null;
  model?: string | null;
}

export interface EffectiveAppSettings {
  agent: AgentKind;
  claudeModel: string;
  claudeMaxBudgetUsd: number;
  agyModel: string;
  agyEffort: AgyConfig['effort'];
  agyTimeoutMinutes: number;
}

export interface UsageRunInput {
  requestId?: number | null;
  appSlug: string;
  agent: AgentKind;
  model: string;
  costUsd?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  durationMs: number;
}

export interface UsageBreakdownRow {
  key: string;
  runs: number;
  costUsd: number;
}

export interface UsageSummary {
  monthCostUsd: number;
  monthRuns: number;
  totalCostUsd: number;
  totalRuns: number;
  monthlyBudgetUsd: number;
  remainingBudgetUsd: number;
  byAgent: UsageBreakdownRow[];
  byApp: UsageBreakdownRow[];
}

function readRawSetting(db: Db, key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row ? row.value : null;
}

function writeRawSetting(db: Db, key: string, value: string, now = Date.now()): void {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, now);
}

function deleteRawSetting(db: Db, key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

function allowedOrDefault(value: string | null, allowed: readonly string[], fallback: string): string {
  const clean = value?.trim() ?? '';
  return clean && allowed.includes(clean) ? clean : fallback;
}

function clampedIntOrDefault(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function getBrainSettings(db: Db, config: Config): BrainSettings {
  const agentRaw = readRawSetting(db, 'agent');
  const claudeModel = allowedOrDefault(readRawSetting(db, 'claude_model'), allowedClaudeModels(config), config.claude.model);
  const claudeBudgetRaw = readRawSetting(db, 'claude_max_budget_usd');
  const agyModel = allowedOrDefault(readRawSetting(db, 'agy_model'), allowedAgyModels(config), config.agy.model);
  const agyEffortRaw = readRawSetting(db, 'agy_effort');
  const agyTimeoutRaw = readRawSetting(db, 'agy_timeout_minutes');
  const maxAttemptsRaw = readRawSetting(db, 'max_attempts');
  const monthlyBudgetRaw = readRawSetting(db, 'monthly_budget_usd');
  const ringOnBuiltRaw = readRawSetting(db, 'ring_on_built');
  const ringOnFailRaw = readRawSetting(db, 'ring_on_fail');
  const geminiLiveModel = allowedOrDefault(
    readRawSetting(db, 'gemini_live_model'),
    allowedGeminiLiveModels(config),
    config.voice.model,
  );
  const geminiVoice = allowedOrDefault(readRawSetting(db, 'gemini_voice'), allowedGeminiVoices(config), config.voice.voice);

  const agent: AgentKind = agentRaw === 'agy' ? 'agy' : agentRaw === 'claude' ? 'claude' : config.defaultAgent;
  const agyEffort: AgyConfig['effort'] =
    agyEffortRaw === 'none' ||
    agyEffortRaw === 'low' ||
    agyEffortRaw === 'medium' ||
    agyEffortRaw === 'high' ||
    agyEffortRaw === 'xhigh' ||
    agyEffortRaw === 'max'
      ? agyEffortRaw
      : config.agy.effort;
  const agyTimeoutMinutes = clampedIntOrDefault(
    agyTimeoutRaw,
    config.agy.timeoutMinutes,
    MIN_AGY_TIMEOUT_MINUTES,
    MAX_AGY_TIMEOUT_MINUTES,
  );
  const maxAttempts = clampedIntOrDefault(maxAttemptsRaw, config.maxAttempts, MIN_MAX_ATTEMPTS, MAX_MAX_ATTEMPTS);
  const claudeMaxBudgetUsd =
    claudeBudgetRaw !== null && Number(claudeBudgetRaw) > 0 ? Number(claudeBudgetRaw) : config.claude.maxBudgetUsd;
  const monthlyBudgetUsd =
    monthlyBudgetRaw !== null && Number(monthlyBudgetRaw) >= 0 ? Number(monthlyBudgetRaw) : config.monthlyBudgetUsd;
  const ringOnBuilt = ringOnBuiltRaw === null ? config.voice.ringOnBuilt : ringOnBuiltRaw === '1';
  const ringOnFail = ringOnFailRaw === null ? config.voice.ringOnFail : ringOnFailRaw === '1';

  return {
    agent,
    claudeModel,
    claudeMaxBudgetUsd,
    agyModel,
    agyEffort,
    agyTimeoutMinutes,
    maxAttempts,
    monthlyBudgetUsd,
    ringOnBuilt,
    ringOnFail,
    geminiLiveModel,
    geminiVoice,
  };
}

export function saveBrainSettings(db: Db, patch: Partial<BrainSettings>, now = Date.now()): void {
  tx(db, () => {
    if (patch.agent !== undefined) writeRawSetting(db, 'agent', patch.agent, now);
    if (patch.claudeModel !== undefined && patch.claudeModel.trim()) {
      writeRawSetting(db, 'claude_model', patch.claudeModel.trim(), now);
    }
    if (patch.claudeMaxBudgetUsd !== undefined && Number.isFinite(patch.claudeMaxBudgetUsd) && patch.claudeMaxBudgetUsd > 0) {
      writeRawSetting(db, 'claude_max_budget_usd', String(patch.claudeMaxBudgetUsd), now);
    }
    if (patch.agyModel !== undefined && patch.agyModel.trim()) writeRawSetting(db, 'agy_model', patch.agyModel.trim(), now);
    if (patch.agyEffort !== undefined) writeRawSetting(db, 'agy_effort', patch.agyEffort, now);
    if (patch.agyTimeoutMinutes !== undefined && Number.isFinite(patch.agyTimeoutMinutes)) {
      const clamped = Math.min(MAX_AGY_TIMEOUT_MINUTES, Math.max(MIN_AGY_TIMEOUT_MINUTES, Math.round(patch.agyTimeoutMinutes)));
      writeRawSetting(db, 'agy_timeout_minutes', String(clamped), now);
    }
    if (patch.maxAttempts !== undefined && Number.isFinite(patch.maxAttempts)) {
      const clamped = Math.min(MAX_MAX_ATTEMPTS, Math.max(MIN_MAX_ATTEMPTS, Math.round(patch.maxAttempts)));
      writeRawSetting(db, 'max_attempts', String(clamped), now);
    }
    if (patch.monthlyBudgetUsd !== undefined && Number.isFinite(patch.monthlyBudgetUsd) && patch.monthlyBudgetUsd >= 0) {
      writeRawSetting(db, 'monthly_budget_usd', String(patch.monthlyBudgetUsd), now);
    }
    if (patch.ringOnBuilt !== undefined) writeRawSetting(db, 'ring_on_built', patch.ringOnBuilt ? '1' : '0', now);
    if (patch.ringOnFail !== undefined) writeRawSetting(db, 'ring_on_fail', patch.ringOnFail ? '1' : '0', now);
    if (patch.geminiLiveModel !== undefined && patch.geminiLiveModel.trim()) {
      writeRawSetting(db, 'gemini_live_model', patch.geminiLiveModel.trim(), now);
    }
    if (patch.geminiVoice !== undefined && patch.geminiVoice.trim()) {
      writeRawSetting(db, 'gemini_voice', patch.geminiVoice.trim(), now);
    }
  });
}

export function getAppSettingsOverride(db: Db, slug: string): AppSettingsOverride {
  const raw = readRawSetting(db, `app_config:${slug}`);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as AppSettingsOverride;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveAppSettingsOverride(db: Db, slug: string, override: AppSettingsOverride, now = Date.now()): void {
  const cleaned: AppSettingsOverride = {};
  if (override.agent === 'claude' || override.agent === 'agy') cleaned.agent = override.agent;
  if (override.model && override.model.trim()) cleaned.model = override.model.trim();
  if (Object.keys(cleaned).length === 0) {
    deleteRawSetting(db, `app_config:${slug}`);
    return;
  }
  writeRawSetting(db, `app_config:${slug}`, JSON.stringify(cleaned), now);
}

export function resolveAppSettings(db: Db, config: Config, slug: string): EffectiveAppSettings {
  const global = getBrainSettings(db, config);
  const ov = getAppSettingsOverride(db, slug);
  const agent = ov.agent ?? global.agent;
  const validClaudeModel = ov.model && allowedClaudeModels(config).includes(ov.model) ? ov.model : null;
  const validAgyModel = ov.model && allowedAgyModels(config).includes(ov.model) ? ov.model : null;
  return {
    agent,
    claudeModel: agent === 'claude' && validClaudeModel ? validClaudeModel : global.claudeModel,
    claudeMaxBudgetUsd: global.claudeMaxBudgetUsd,
    agyModel: agent === 'agy' && validAgyModel ? validAgyModel : global.agyModel,
    agyEffort: global.agyEffort,
    agyTimeoutMinutes: global.agyTimeoutMinutes,
  };
}

export function recordUsageRun(db: Db, input: UsageRunInput, now = Date.now()): void {
  db.prepare(
    `INSERT INTO usage_runs (request_id, app_slug, agent, model, cost_usd, input_tokens, output_tokens, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.requestId ?? null,
    input.appSlug,
    input.agent,
    input.model,
    input.costUsd ?? null,
    input.inputTokens ?? null,
    input.outputTokens ?? null,
    Math.max(0, Math.round(input.durationMs)),
    now,
  );
}

export function getUsageSummary(db: Db, config: Config, now = Date.now()): UsageSummary {
  const settings = getBrainSettings(db, config);
  const nowDate = new Date(now);
  const monthStart = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);

  const month = db
    .prepare('SELECT COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS cost FROM usage_runs WHERE created_at >= ?')
    .get(monthStart) as { runs: number; cost: number };
  const total = db
    .prepare('SELECT COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS cost FROM usage_runs')
    .get() as { runs: number; cost: number };
  const byAgent = db
    .prepare(
      `SELECT agent AS key, COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS costUsd
       FROM usage_runs WHERE created_at >= ? GROUP BY agent ORDER BY runs DESC`,
    )
    .all(monthStart) as unknown as UsageBreakdownRow[];
  const byApp = db
    .prepare(
      `SELECT app_slug AS key, COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS costUsd
       FROM usage_runs WHERE created_at >= ? GROUP BY app_slug ORDER BY runs DESC`,
    )
    .all(monthStart) as unknown as UsageBreakdownRow[];

  const monthCostUsd = Number(month.cost ?? 0);
  const totalCostUsd = Number(total.cost ?? 0);
  const remainingBudgetUsd = Math.max(0, settings.monthlyBudgetUsd - monthCostUsd);

  return {
    monthCostUsd,
    monthRuns: month.runs ?? 0,
    totalCostUsd,
    totalRuns: total.runs ?? 0,
    monthlyBudgetUsd: settings.monthlyBudgetUsd,
    remainingBudgetUsd,
    byAgent,
    byApp,
  };
}

export function requestUsage(db: Db, requestId: number): { runs: number; costUsd: number } {
  const row = db
    .prepare('SELECT COUNT(*) AS runs, COALESCE(SUM(cost_usd), 0) AS cost FROM usage_runs WHERE request_id = ?')
    .get(requestId) as { runs: number; cost: number };
  return { runs: row.runs ?? 0, costUsd: Number(row.cost ?? 0) };
}

export interface DevicePushToken {
  id: number;
  appSlug: string;
  platform: string;
  token: string;
  updatedAt: number;
}

export type VoiceCallDirection = 'outbound' | 'inbound';
export type VoiceCallStatus = 'ringing' | 'active' | 'ended' | 'declined' | 'missed';

export interface VoiceCall {
  id: string;
  appSlug: string;
  requestId: number | null;
  direction: VoiceCallDirection;
  triggerEvent: string;
  reason: string;
  status: VoiceCallStatus;
  transcript: string;
  createdAt: number;
  answeredAt: number | null;
  endedAt: number | null;
}

type PushTokenRow = {
  id: number;
  app_slug: string;
  platform: string;
  token: string;
  updated_at: number;
};

type VoiceCallRow = {
  id: string;
  app_slug: string;
  request_id: number | null;
  direction: VoiceCallDirection;
  trigger_event: string;
  reason: string;
  status: VoiceCallStatus;
  transcript: string;
  created_at: number;
  answered_at: number | null;
  ended_at: number | null;
};

function toVoiceCall(r: VoiceCallRow): VoiceCall {
  return {
    id: r.id,
    appSlug: r.app_slug,
    requestId: r.request_id,
    direction: r.direction,
    triggerEvent: r.trigger_event,
    reason: r.reason,
    status: r.status,
    transcript: r.transcript,
    createdAt: r.created_at,
    answeredAt: r.answered_at,
    endedAt: r.ended_at,
  };
}

export function upsertPushToken(
  db: Db,
  appSlug: string,
  token: string,
  platform = 'android',
  now = Date.now(),
): void {
  const clean = token.trim();
  if (!clean) return;
  db.prepare(
    `INSERT INTO device_push_tokens (app_slug, platform, token, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(app_slug, token) DO UPDATE SET updated_at = excluded.updated_at, platform = excluded.platform`,
  ).run(appSlug, platform, clean, now);
}

export function listPushTokens(db: Db, appSlug: string): DevicePushToken[] {
  const rows = db
    .prepare('SELECT * FROM device_push_tokens WHERE app_slug = ? ORDER BY updated_at DESC')
    .all(appSlug) as unknown as PushTokenRow[];
  return rows.map((r) => ({
    id: r.id,
    appSlug: r.app_slug,
    platform: r.platform,
    token: r.token,
    updatedAt: r.updated_at,
  }));
}

export function deletePushToken(db: Db, token: string): void {
  db.prepare('DELETE FROM device_push_tokens WHERE token = ?').run(token);
}

export function createVoiceCall(
  db: Db,
  input: {
    id: string;
    appSlug: string;
    requestId?: number | null;
    direction: VoiceCallDirection;
    triggerEvent?: string;
    reason?: string;
    status?: VoiceCallStatus;
  },
  now = Date.now(),
): VoiceCall {
  const status = input.status ?? (input.direction === 'inbound' ? 'ringing' : 'active');
  const answeredAt = status === 'active' ? now : null;
  db.prepare(
    `INSERT INTO voice_calls (id, app_slug, request_id, direction, trigger_event, reason, status, transcript, created_at, answered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
  ).run(
    input.id,
    input.appSlug,
    input.requestId ?? null,
    input.direction,
    input.triggerEvent ?? (input.direction === 'inbound' ? 'update' : 'user_call'),
    input.reason ?? '',
    status,
    now,
    answeredAt,
  );
  return getVoiceCall(db, input.id)!;
}

export function getVoiceCall(db: Db, id: string): VoiceCall | null {
  const r = db.prepare('SELECT * FROM voice_calls WHERE id = ?').get(id) as VoiceCallRow | undefined;
  return r ? toVoiceCall(r) : null;
}

export function markVoiceCallAnswered(db: Db, id: string, now = Date.now()): boolean {
  const res = db
    .prepare(`UPDATE voice_calls SET status = 'active', answered_at = COALESCE(answered_at, ?) WHERE id = ? AND status IN ('ringing', 'active')`)
    .run(now, id);
  return res.changes === 1;
}

export function finishVoiceCall(
  db: Db,
  id: string,
  status: 'ended' | 'declined' | 'missed',
  transcript?: string,
  now = Date.now(),
): boolean {
  const res =
    transcript !== undefined
      ? db.prepare('UPDATE voice_calls SET status = ?, transcript = ?, ended_at = ? WHERE id = ?').run(status, transcript.slice(0, 32_000), now, id)
      : db.prepare('UPDATE voice_calls SET status = ?, ended_at = ? WHERE id = ?').run(status, now, id);
  return res.changes === 1;
}

export function listVoiceCallsForApp(db: Db, appSlug: string, limit = 10): VoiceCall[] {
  const rows = db
    .prepare('SELECT * FROM voice_calls WHERE app_slug = ? ORDER BY created_at DESC LIMIT ?')
    .all(appSlug, limit) as unknown as VoiceCallRow[];
  return rows.map(toVoiceCall);
}
