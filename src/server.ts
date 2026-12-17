import fs from 'node:fs';
import path from 'node:path';

import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { WebSocketServer } from 'ws';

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
  isAllowedEmail,
} from './config.ts';
import type { Db } from './db.ts';
import type { Session } from './auth.ts';
import {
  clearFailures,
  consumeOAuthState,
  createDownloadToken,
  createOAuthState,
  createSession,
  deleteSession,
  getSession,
  pkceChallenge,
  recordFailure,
  retryAfterSeconds,
  useDownloadToken,
} from './auth.ts';
import type { GitHubClient } from './github.ts';
import { parseGitHubRepo, verifyGitHubWebhookSignature } from './github.ts';
import type { GoogleAuth, GoogleIdentity } from './google.ts';
import { authorizeUrl } from './google.ts';
import type { PushNotifier } from './push/fcm.ts';
import type { App, Build, Request, RequestStatus } from './store.ts';
import {
  appendLog,
  buildForRequest,
  countRequests,
  createRequest,
  createRevertRequest,
  createSyncBuildRequest,
  discardRequestById,
  finishVoiceCall,
  forceRequest,
  getApp,
  getAppSettingsOverride,
  getBrainSettings,
  getBuild,
  getRequest,
  getUsageSummary,
  getVoiceCall,
  hasBuildOrPendingSyncForSha,
  latestBuild,
  listApps,
  listBuilds,
  listRequests,
  listVoiceCallsForApp,
  promoteIssueRequest,
  requestUsage,
  resolveAppSettings,
  retryRequestById,
  saveAppSettingsOverride,
  saveBrainSettings,
  setFavorite,
  upsertPushToken,
} from './store.ts';
import { runVoiceCallSession } from './voice/callSession.ts';
import type { GeminiLiveConnector } from './voice/geminiLive.ts';
import { appPage } from './web/catalog.ts';
import { errorMessage } from './web/copy.ts';
import type { Raw } from './web/html.ts';
import {
  API_STATUS_LABEL,
  FORCED_LOG_LINE,
  STATUS_LABEL,
  html,
  page,
  parseLog,
  plainText,
  raw,
  richText,
  splitRuns,
  timeTag,
} from './web/html.ts';
import { FAVICON_SVG, ICONS } from './web/icons.ts';
import { BRAND_MARK, appDetailPage, footer, landingPage, privacyPage, signInButton } from './web/landing.ts';
import { MAX_LENGTH, MIN_LENGTH, validateRequestText } from './worker/moderation.ts';

const FONTS_DIR = path.join(import.meta.dirname, '..', 'public', 'fonts');
const SESSION_COOKIE = 'cb_session';
const OAUTH_COOKIE = 'cb_oauth';
const OAUTH_COOKIE_PATH = '/auth/google';
const LOGIN_NEXT = ['/admin', '/apks'];
const ADMIN_REFRESH_SEC = 10;

export interface ServerDeps {
  config: Config;
  db: Db;
  google?: GoogleAuth;
  push?: PushNotifier;
  github?: GitHubClient;
  geminiConnector?: GeminiLiveConnector;
  wakeWorker?: () => void;
  abortWorker?: (requestId: number, reason?: string) => boolean;
}

type LoginOutcome =
  | { ok: true; token: string; email: string; name: string }
  | { ok: false; status: number; error: string };

interface ComposerDraft {
  appSlug: string;
  text: string;
  allowCore: boolean;
  runDirect: boolean;
  error: string;
}

function cookies(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(reply: FastifyReply, config: Config, name: string, value: string, maxAgeSec: number, cookiePath: string) {
  const secure = config.publicUrl.startsWith('https://') ? '; Secure' : '';
  reply.header(
    'set-cookie',
    `${name}=${encodeURIComponent(value)}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`,
  );
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : undefined;
}

function buildJson(b: Build | null) {
  return b ? { versionCode: b.versionCode, commit: b.commitSha.slice(0, 7), createdAt: b.createdAt } : null;
}

function isForceableRequest(r: Request): boolean {
  return r.kind === 'change' && (r.status === 'failed' || r.status === 'discarded');
}

function isRetryableRequest(r: Request): boolean {
  return r.status === 'failed' || r.status === 'discarded';
}

function isCancellableRequest(r: Request): boolean {
  return r.status === 'issue' || r.status === 'approved' || r.status === 'running';
}

function isRunnableLocally(r: Request): boolean {
  return r.status === 'issue';
}

function requestJson(db: Db, r: Request) {
  return {
    id: r.id,
    kind: r.kind,
    text: r.text,
    status: r.status,
    statusLabel: API_STATUS_LABEL[r.status] ?? r.status,
    issueNumber: r.issueNumber,
    issueUrl: r.issueUrl,
    reason: r.reason ? plainText(r.reason) : r.reason,
    createdAt: r.createdAt,
    finishedAt: r.finishedAt,
    forceable: isForceableRequest(r),
    cancellable: isCancellableRequest(r),
    runnableLocally: isRunnableLocally(r),
    build: buildJson(buildForRequest(db, r.id)),
  };
}

function appJson(db: Db, a: App) {
  return { slug: a.slug, name: a.name, latest: buildJson(latestBuild(db, a.slug)) };
}

export function buildServer({
  config,
  db,
  google,
  push,
  github,
  geminiConnector,
  wakeWorker,
  abortWorker,
}: ServerDeps): FastifyInstance {
  const app = Fastify({ trustProxy: config.trustProxy, logger: false, bodyLimit: 64 * 1024 });
  const voiceWss = new WebSocketServer({ noServer: true });

  function validSession(token: string | undefined): Session | null {
    const s = getSession(db, token);
    if (!s || !isAllowedEmail(config, s.email)) return null;
    return s;
  }

  function webSession(req: FastifyRequest): Session | null {
    return validSession(cookies(req)[SESSION_COOKIE]);
  }

  function apiSession(req: FastifyRequest, reply: FastifyReply): Session | null {
    const s = validSession(bearer(req));
    if (!s) {
      reply.code(401).send({ error: 'Sesión vencida o cuenta no autorizada. Vuelve a entrar.' });
      return null;
    }
    return s;
  }

  function existingApp(slug: string, reply: FastifyReply): App | null {
    const a = getApp(db, slug);
    if (!a) {
      reply.code(404).send({ error: 'Esa app no existe.' });
      return null;
    }
    return a;
  }

  async function submitOwnerRequest(
    slug: string,
    text: string,
    opts?: { allowCore?: boolean; mode?: 'issue' | 'direct'; authorEmail?: string; authorName?: string },
  ) {
    const checked = validateRequestText(text);
    if (!checked.ok) return { ok: false as const, error: checked.error };
    const targetApp = getApp(db, slug);
    if (!targetApp) return { ok: false as const, error: 'Esa app no existe.' };
    const effectiveMode = opts?.mode ?? (github?.enabled ? 'issue' : 'direct');
    if (effectiveMode === 'issue') {
      if (!github?.enabled) {
        return { ok: false as const, error: 'GitHub Issues no está configurado (falta GITHUB_TOKEN).' };
      }
      let issue: { number: number; url: string };
      try {
        issue = await github.createIssue({
          repoUrl: targetApp.repoUrl,
          appName: targetApp.name,
          text: checked.text,
          authorEmail: opts?.authorEmail ?? null,
          authorName: opts?.authorName ?? null,
          allowCore: opts?.allowCore === true,
          label: config.github.issueLabel,
        });
      } catch (e) {
        return { ok: false as const, error: `No se pudo crear el issue en GitHub: ${(e as Error).message}` };
      }
      const created = createRequest(db, {
        appSlug: slug,
        text: checked.text,
        authorEmail: opts?.authorEmail ?? null,
        authorName: opts?.authorName ?? null,
        forced: opts?.allowCore === true,
        status: 'issue',
        issueNumber: issue.number,
        issueUrl: issue.url,
      });
      if (created.ok) appendLog(db, created.request.id, `Issue #${issue.number} creado en GitHub (${issue.url})`);
      return created;
    }
    const created = createRequest(db, {
      appSlug: slug,
      text: checked.text,
      authorEmail: opts?.authorEmail ?? null,
      authorName: opts?.authorName ?? null,
      forced: opts?.allowCore === true,
      status: 'approved',
    });
    if (created.ok) wakeWorker?.();
    return created;
  }

  async function runOwnerRequestLocally(id: number, opts?: { allowCore?: boolean }): Promise<boolean> {
    const target = getRequest(db, id);
    if (!target || target.status !== 'issue') return false;
    const promoted = promoteIssueRequest(db, id, opts);
    if (!promoted) return false;
    appendLog(db, id, 'Promovida por el dueño para ejecución directa en Cerebro.');
    if (target.issueNumber && github?.enabled) {
      const targetApp = getApp(db, target.appSlug);
      if (targetApp) {
        try {
          await github.markHandledByCerebro(
            targetApp.repoUrl,
            target.issueNumber,
            `Tomada directamente por el worker de Cerebro (solicitud #${id}).`,
          );
        } catch (e) {
          appendLog(db, id, `Aviso: no se pudo etiquetar el issue #${target.issueNumber} en GitHub: ${(e as Error).message}`);
        }
      }
    }
    wakeWorker?.();
    return true;
  }

  async function cancelOwnerRequest(id: number, reason = 'Cancelada por el dueño.'): Promise<boolean> {
    const target = getRequest(db, id);
    if (!target) return false;
    const cleanReason = reason.trim().slice(0, 200) || 'Cancelada por el dueño.';
    const changed = discardRequestById(db, id, cleanReason);
    if (!changed) return false;
    appendLog(db, id, cleanReason);
    abortWorker?.(id, cleanReason);
    if (target.status === 'issue' && target.issueNumber && github?.enabled) {
      const targetApp = getApp(db, target.appSlug);
      if (targetApp) {
        try {
          await github.markHandledByCerebro(targetApp.repoUrl, target.issueNumber, `Descartada desde Cerebro: ${cleanReason}`, {
            close: true,
          });
        } catch (e) {
          appendLog(db, id, `Aviso: no se pudo cerrar el issue #${target.issueNumber} en GitHub: ${(e as Error).message}`);
        }
      }
    }
    return true;
  }

  function blockedError(ip: string): string | null {
    const wait = retryAfterSeconds(db, ip);
    return wait > 0 ? `Demasiados intentos. Espera ${Math.ceil(wait / 60)} min.` : null;
  }

  function startSession(identity: GoogleIdentity): LoginOutcome {
    if (!isAllowedEmail(config, identity.email)) {
      return { ok: false, status: 403, error: 'Tu cuenta no está autorizada en este Cerebro.' };
    }
    const token = createSession(db, identity.email, identity.name, config.sessionDays);
    return { ok: true, token, email: identity.email, name: identity.name };
  }

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
  });

  app.get('/health', async () => ({ ok: true }));

  app.register(async (webhookApp) => {
    webhookApp.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
      done(null, body);
    });

    webhookApp.post('/webhooks/github', async (req, reply) => {
      if (!config.github.webhookSecret) {
        return reply.code(503).send({ error: 'GitHub webhook is not configured.' });
      }
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body ?? ''), 'utf8');
      const sig = typeof req.headers['x-hub-signature-256'] === 'string' ? req.headers['x-hub-signature-256'] : undefined;
      if (!verifyGitHubWebhookSignature(rawBody, sig, config.github.webhookSecret)) {
        return reply.code(401).send({ error: 'Invalid webhook signature.' });
      }
      const event = typeof req.headers['x-github-event'] === 'string' ? req.headers['x-github-event'] : '';
      if (event === 'ping') return { ok: true, pong: true };
      if (event !== 'push') return { ok: true, ignored: event || 'unsupported_event' };

      let payload: {
        ref?: string;
        after?: string;
        deleted?: boolean;
        repository?: { full_name?: string };
        head_commit?: { message?: string };
      };
      try {
        payload = JSON.parse(rawBody.toString('utf8')) as typeof payload;
      } catch {
        return reply.code(400).send({ error: 'Invalid JSON payload.' });
      }

      if (payload.deleted) return { ok: true, ignored: 'branch_deleted' };
      const fullName = payload.repository?.full_name?.trim().toLowerCase();
      const sha = typeof payload.after === 'string' ? payload.after.trim() : '';
      if (!fullName || !/^[0-9a-f]{40}$/i.test(sha) || /^0+$/.test(sha)) {
        return { ok: true, ignored: 'no_commit' };
      }
      const targetApp = listApps(db).find((a) => parseGitHubRepo(a.repoUrl)?.fullName.toLowerCase() === fullName);
      if (!targetApp) return { ok: true, ignored: 'unknown_repo' };
      if (payload.ref !== `refs/heads/${targetApp.branch}`) {
        return { ok: true, ignored: 'other_branch' };
      }
      if (hasBuildOrPendingSyncForSha(db, targetApp.slug, sha)) {
        return { ok: true, ignored: 'already_built' };
      }

      const subject = payload.head_commit?.message?.split('\n')[0]?.trim() || `Sync build ${sha.slice(0, 7)}`;
      const created = createSyncBuildRequest(db, {
        appSlug: targetApp.slug,
        sha,
        text: subject,
      });
      appendLog(db, created.id, `Webhook push recibido para ${fullName}@${targetApp.branch} (${sha.slice(0, 7)})`);
      wakeWorker?.();
      return reply.code(202).send({ ok: true, requestId: created.id, appSlug: targetApp.slug, sha });
    });
  });

  const FONT_FILES = new Set(['bricolage-grotesque-latin.woff2', 'bricolage-grotesque-latin-ext.woff2']);
  app.get<{ Params: { file: string } }>('/fonts/:file', async (req, reply) => {
    if (!FONT_FILES.has(req.params.file)) return reply.code(404).send('Not found');
    reply.type('font/woff2').header('cache-control', 'public, max-age=31536000, immutable');
    return reply.send(fs.createReadStream(path.join(FONTS_DIR, req.params.file)));
  });

  app.get('/favicon.svg', async (_req, reply) =>
    reply.type('image/svg+xml').header('cache-control', 'public, max-age=86400').send(FAVICON_SVG),
  );
  app.get('/favicon.ico', async (_req, reply) => reply.redirect('/favicon.svg', 301));

  app.get('/', async (req, reply) => {
    if (webSession(req) !== null) return reply.redirect('/admin', 303);
    return reply.type('text/html; charset=utf-8').send(page('Cerebro', landingPage(google !== undefined), { bodyClass: 'landing' }));
  });

  for (const route of ['/privacy', '/privacidad']) {
    app.get(route, async (req, reply) =>
      reply
        .type('text/html; charset=utf-8')
        .send(page('Privacy · Cerebro', privacyPage(google !== undefined, webSession(req) !== null), { bodyClass: 'landing' })),
    );
  }

  app.get<{ Params: { slug: string } }>('/apps/:slug', async (req, reply) => {
    const info = appPage(req.params.slug);
    const a = getApp(db, req.params.slug);
    if (!info || !a) {
      return reply
        .code(404)
        .type('text/html; charset=utf-8')
        .send(page('Cerebro', html`<div class="card">That app does not exist. <a href="/">Go back</a></div>`));
    }
    const hasBuild = !!latestBuild(db, a.slug);
    const body = appDetailPage(info, hasBuild, google !== undefined, webSession(req) !== null);
    return reply.type('text/html; charset=utf-8').send(page(`${info.name} · Cerebro`, body, { bodyClass: 'landing' }));
  });

  app.get<{ Params: { slug: string } }>('/apps/:slug/apk', async (req, reply) => {
    const a = getApp(db, req.params.slug);
    const b = a && appPage(a.slug) ? latestBuild(db, a.slug) : null;
    const file = a && b ? path.join(config.apksDir, a.slug, b.apkFile) : '';
    if (!a || !b || !fs.existsSync(file)) return reply.code(404).send('There is no published APK of this app yet.');
    reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="${a.slug}.apk"`)
      .header('cache-control', 'no-store');
    return reply.send(fs.createReadStream(file));
  });

  app.post('/api/login', async (_req, reply) =>
    reply.code(410).send({ error: 'Actualiza la app: ahora se entra con tu cuenta de Google.' }),
  );

  app.post('/api/login/google', async (req, reply) => {
    if (!google) return reply.code(503).send({ error: 'El inicio de sesión con Google no está configurado.' });
    const blocked = blockedError(req.ip);
    if (blocked) return reply.code(429).send({ error: blocked });
    const body = (req.body ?? {}) as { idToken?: unknown; app?: unknown };
    const appSlug = typeof body.app === 'string' ? body.app : null;
    if (appSlug && !getApp(db, appSlug)) return reply.code(404).send({ error: 'Esa app no existe.' });
    let identity: GoogleIdentity;
    try {
      identity = await google.verifier.verify(String(body.idToken ?? ''));
    } catch {
      recordFailure(db, req.ip);
      return reply.code(401).send({ error: 'No se pudo verificar tu cuenta de Google.' });
    }
    clearFailures(db, req.ip);
    const res = startSession(identity);
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    return {
      token: res.token,
      user: { name: res.name },
      apps: listApps(db).map((a) => appJson(db, a)),
    };
  });

  app.get('/api/apps', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    return { apps: listApps(db).map((a) => appJson(db, a)) };
  });

  app.get<{ Params: { slug: string } }>('/api/apps/:slug/requests', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    if (!existingApp(req.params.slug, reply)) return reply;
    return {
      requests: listRequests(db, { appSlug: req.params.slug, limit: 20 }).map((r) => requestJson(db, r)),
    };
  });

  app.post<{ Params: { slug: string } }>('/api/apps/:slug/requests', async (req, reply) => {
    const s = apiSession(req, reply);
    if (!s) return reply;
    if (!existingApp(req.params.slug, reply)) return reply;
    const body = (req.body ?? {}) as { text?: unknown; allowCore?: unknown; mode?: unknown };
    const text = String(body.text ?? '');
    const mode = body.mode === 'direct' || body.mode === 'issue' ? body.mode : undefined;
    const res = await submitOwnerRequest(req.params.slug, text, {
      allowCore: body.allowCore === true,
      mode,
      authorEmail: s.email,
      authorName: s.name,
    });
    if (!res.ok) return reply.code(400).send({ error: res.error });
    return reply.code(201).send({ request: requestJson(db, res.request) });
  });

  app.post<{ Params: { slug: string; id: string } }>('/api/apps/:slug/requests/:id/run-local', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    if (!existingApp(req.params.slug, reply)) return reply;
    const id = Number(req.params.id);
    const target = Number.isInteger(id) ? getRequest(db, id) : null;
    if (!target || target.appSlug !== req.params.slug) {
      return reply.code(404).send({ error: 'Solicitud no encontrada.' });
    }
    const allowCore = (req.body as { allowCore?: unknown } | undefined)?.allowCore === true;
    if (!(await runOwnerRequestLocally(id, { allowCore }))) {
      return reply.code(400).send({ error: 'Esta solicitud no está en estado Issue.' });
    }
    return { request: requestJson(db, getRequest(db, id)!) };
  });

  app.post<{ Params: { slug: string; id: string } }>('/api/apps/:slug/requests/:id/force', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    if (!existingApp(req.params.slug, reply)) return reply;
    const id = Number(req.params.id);
    const target = Number.isInteger(id) ? getRequest(db, id) : null;
    if (!target || target.appSlug !== req.params.slug) {
      return reply.code(404).send({ error: 'Solicitud no encontrada.' });
    }
    const notes = String((req.body as { notes?: unknown } | undefined)?.notes ?? '').trim();
    if (!forceRequest(db, id, { notes })) {
      return reply.code(400).send({ error: 'Esta solicitud no se puede forzar en su estado actual.' });
    }
    appendLog(db, id, notes ? `${FORCED_LOG_LINE} (${notes.slice(0, 140)})` : FORCED_LOG_LINE);
    wakeWorker?.();
    return { request: requestJson(db, getRequest(db, id)!) };
  });

  app.post<{ Params: { slug: string; id: string } }>('/api/apps/:slug/requests/:id/cancel', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    if (!existingApp(req.params.slug, reply)) return reply;
    const id = Number(req.params.id);
    const target = Number.isInteger(id) ? getRequest(db, id) : null;
    if (!target || target.appSlug !== req.params.slug) {
      return reply.code(404).send({ error: 'Solicitud no encontrada.' });
    }
    if (!isCancellableRequest(target)) {
      return reply.code(400).send({ error: 'Esta solicitud no se puede cancelar en su estado actual.' });
    }
    const reason = String((req.body as { reason?: unknown } | undefined)?.reason ?? '').trim();
    if (!(await cancelOwnerRequest(id, reason || 'Cancelada por el dueño.'))) {
      return reply.code(400).send({ error: 'Esta solicitud no se puede cancelar en su estado actual.' });
    }
    return { request: requestJson(db, getRequest(db, id)!) };
  });

  app.post<{ Params: { slug: string } }>('/api/apps/:slug/download-link', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    const a = existingApp(req.params.slug, reply);
    if (!a) return reply;
    if (!latestBuild(db, a.slug)) return reply.code(404).send({ error: 'Todavía no hay una versión publicada de esta app.' });
    const token = createDownloadToken(db, a.slug);
    return { url: `${config.publicUrl}/apks/${a.slug}/latest.apk?dl=${token}` };
  });

  app.get<{ Querystring: { app?: string } }>('/api/push/config', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    const slug = String(req.query.app ?? '').trim();
    if (!slug || !existingApp(slug, reply)) return reply;
    const fcm = push?.clientConfig(slug) ?? null;
    return {
      configured: Boolean(push?.enabled && fcm),
      voiceConfigured: Boolean(config.voice.geminiApiKey),
      fcm,
    };
  });

  app.post('/api/devices/push-token', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    const body = (req.body ?? {}) as { app?: unknown; token?: unknown; platform?: unknown };
    const slug = typeof body.app === 'string' ? body.app.trim() : '';
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const platform = typeof body.platform === 'string' && body.platform.trim() ? body.platform.trim() : 'android';
    if (!slug || !existingApp(slug, reply)) return reply;
    if (!token || token.length > 512) return reply.code(400).send({ error: 'Token FCM inválido.' });
    upsertPushToken(db, slug, token, platform);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/calls/:id/decline', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    const call = getVoiceCall(db, req.params.id);
    if (!call) return reply.code(404).send({ error: 'Llamada no encontrada.' });
    finishVoiceCall(db, call.id, 'declined');
    return { ok: true };
  });

  app.get<{ Params: { slug: string } }>('/api/apps/:slug/calls', async (req, reply) => {
    if (!apiSession(req, reply)) return reply;
    if (!existingApp(req.params.slug, reply)) return reply;
    return { calls: listVoiceCallsForApp(db, req.params.slug, 10) };
  });

  app.server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const match = /^\/api\/apps\/([^/]+)\/voice$/.exec(parsedUrl.pathname);
    if (!match) return;

    const slug = decodeURIComponent(match[1]);
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : parsedUrl.searchParams.get('token')?.trim() ?? '';
    const session = validSession(token);
    if (!session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const targetApp = getApp(db, slug);
    if (!targetApp) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const incomingCallId = parsedUrl.searchParams.get('callId')?.trim() || undefined;
    voiceWss.handleUpgrade(req, socket, head, (ws) => {
      void runVoiceCallSession(ws, {
        db,
        config,
        app: targetApp,
        callerEmail: session.email,
        callerName: session.name,
        incomingCallId,
        submitRequest: submitOwnerRequest,
        runRequestLocally: runOwnerRequestLocally,
        cancelRequest: cancelOwnerRequest,
        wakeWorker,
        abortWorker,
        connector: geminiConnector,
      });
    });
  });

  app.addHook('onClose', async () => {
    for (const client of voiceWss.clients) {
      client.close(1001, 'server_shutdown');
    }
    voiceWss.close();
  });

  app.get<{ Querystring: { next?: string } }>('/auth/google/start', async (req, reply) => {
    if (!google) return reply.code(503).send('Google sign-in is not configured.');
    const requestedNext = req.query.next ?? '';
    const next = LOGIN_NEXT.includes(requestedNext) ? (requestedNext === '/apks' ? '/admin' : requestedNext) : '/admin';
    const start = createOAuthState(db, next);
    setCookie(reply, config, OAUTH_COOKIE, start.browserToken, 600, OAUTH_COOKIE_PATH);
    return reply.redirect(
      authorizeUrl(google.clientId, `${config.publicUrl}/auth/google/callback`, start.state, start.nonce, pkceChallenge(start.verifier)),
      302,
    );
  });

  app.get<{ Querystring: { code?: string; state?: string } }>('/auth/google/callback', async (req, reply) => {
    reply.type('text/html; charset=utf-8');
    const fail = (status: number, message: string) =>
      reply.code(status).send(page('Cerebro', html`<div class="card"><p class="error">${message}</p><p><a href="/">Go back</a></p></div>`));
    if (!google) return fail(503, 'Google sign-in is not configured.');
    const blocked = blockedError(req.ip);
    if (blocked) return fail(429, 'Too many attempts. Try again in a few minutes.');
    const state = req.query.state ? consumeOAuthState(db, req.query.state, cookies(req)[OAUTH_COOKIE]) : null;
    if (!state || !req.query.code) return fail(400, 'The sign-in expired or is not valid. Try again.');
    let identity: GoogleIdentity;
    try {
      const idToken = await google.exchange.exchange(req.query.code, state.verifier, `${config.publicUrl}/auth/google/callback`);
      identity = await google.verifier.verify(idToken, state.nonce);
    } catch {
      recordFailure(db, req.ip);
      return fail(401, 'Your Google account could not be verified.');
    }
    clearFailures(db, req.ip);
    const res = startSession(identity);
    if (!res.ok) return fail(res.status, 'Your Google account is not on the whitelist for this Cerebro.');
    setCookie(reply, config, SESSION_COOKIE, res.token, config.sessionDays * 86400, '/');
    setCookie(reply, config, OAUTH_COOKIE, '', 0, OAUTH_COOKIE_PATH);
    return reply.redirect(state.next, 303);
  });

  for (const logoutRoute of ['/logout', '/apks/logout']) {
    app.post(logoutRoute, async (req, reply) => {
      deleteSession(db, cookies(req)[SESSION_COOKIE]);
      setCookie(reply, config, SESSION_COOKIE, '', 0, '/');
      return reply.redirect('/', 303);
    });
  }

  app.get('/apks', async (req, reply) => {
    return reply.redirect(webSession(req) ? '/admin' : '/', 303);
  });

  app.get<{ Params: { slug: string }; Querystring: { dl?: string } }>('/apks/:slug/latest.apk', async (req, reply) => {
    const slug = req.params.slug;
    const authorized = webSession(req) !== null || (!!req.query.dl && useDownloadToken(db, req.query.dl, slug));
    const a = getApp(db, slug);
    if (!authorized || !a) return reply.code(404).send('Not found');
    const b = latestBuild(db, a.slug);
    if (!b) return reply.code(404).send('There is no published APK of this app yet.');
    const file = path.join(config.apksDir, slug, b.apkFile);
    if (!fs.existsSync(file)) return reply.code(404).send('The APK file is not on the server.');
    reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="${slug}-v${b.versionCode}.apk"`)
      .header('cache-control', 'no-store');
    return reply.send(fs.createReadStream(file));
  });

  type AdminView = 'inbox' | 'builds' | 'settings';
  type AdminBox = 'building' | 'issues' | 'failed' | 'done';

  const ADMIN_VIEWS: { key: AdminView; label: string }[] = [
    { key: 'inbox', label: 'Inbox' },
    { key: 'builds', label: 'Builds' },
    { key: 'settings', label: 'Settings' },
  ];
  const BOXES: { key: AdminBox; label: string; statuses: RequestStatus[] }[] = [
    { key: 'building', label: 'Building', statuses: ['approved', 'running'] },
    { key: 'issues', label: 'Issues', statuses: ['issue'] },
    { key: 'failed', label: 'Failed', statuses: ['failed'] },
    { key: 'done', label: 'Done', statuses: ['built', 'failed', 'discarded'] },
  ];
  const HISTORY_FILTERS: { key: string; label: string; statuses: RequestStatus[] }[] = [
    { key: 'all', label: 'All', statuses: ['built', 'failed', 'discarded'] },
    { key: 'built', label: 'Built', statuses: ['built'] },
    { key: 'failed', label: 'Failed', statuses: ['failed'] },
    { key: 'discarded', label: 'Discarded', statuses: ['discarded'] },
  ];
  const HISTORY_PAGE = 10;

  interface AdminLink {
    view?: AdminView;
    app?: string;
    box?: AdminBox;
    hist?: string;
    shown?: number;
    id?: number;
  }

  interface AdminShell {
    view: AdminView;
    appSlug: string | undefined;
    apps: App[];
    buildingBy: Map<string, number>;
    buildingCount: number;
    settings: ReturnType<typeof getBrainSettings>;
    usage: ReturnType<typeof getUsageSummary>;
  }

  function adminHref(link: AdminLink): string {
    const entries = Object.entries({ ...link, view: link.view === 'inbox' ? undefined : link.view })
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => [k, String(v)]);
    const qs = new URLSearchParams(entries).toString();
    return qs ? `/admin?${qs}` : '/admin';
  }

  function pickBox(query: { box?: string; hist?: string; shown?: string }, building: number, issuesCount: number): AdminBox {
    const asked = BOXES.find((b) => b.key === query.box);
    if (asked) return asked.key;
    if (query.hist !== undefined || query.shown !== undefined) return 'done';
    if (building) return 'building';
    if (issuesCount) return 'issues';
    return 'done';
  }

  function adminPage(title: string, shell: AdminShell, body: Raw, refreshSec?: number): string {
    return page(title, html`${adminBar(shell)}<main class="admin-main">${body}</main>`, { bodyClass: 'admin', bare: true, refreshSec });
  }

  function buildSummary(b: Build): string {
    const r = getRequest(db, b.requestId);
    if (!r) return `Version ${b.versionCode}`;
    if (r.kind === 'revert') return `Undoes change ${r.revertSha?.slice(0, 7) ?? ''}`.trim();
    if (r.kind === 'sync_build') return r.text;
    if (!r.authorEmail) return 'Base version, built by hand';
    return r.text;
  }

  function renderConsole(
    query: { app?: string; view?: string; box?: string; hist?: string; shown?: string; id?: string; saved?: string },
    draft?: ComposerDraft,
  ): string {
    const buildingBy = new Map<string, number>();
    for (const r of listRequests(db, { statuses: BOXES[0].statuses, limit: 500 })) {
      buildingBy.set(r.appSlug, (buildingBy.get(r.appSlug) ?? 0) + 1);
    }
    const apps = listApps(db).sort(
      (x, y) =>
        Number(Boolean(y.favorite)) - Number(Boolean(x.favorite)) ||
        (buildingBy.get(y.slug) ?? 0) - (buildingBy.get(x.slug) ?? 0) ||
        x.name.localeCompare(y.name),
    );
    const current = apps.find((a) => a.slug === (draft?.appSlug ?? query.app));
    const appSlug = draft ? undefined : current?.slug;
    const view = draft ? 'inbox' : (ADMIN_VIEWS.find((v) => v.key === query.view)?.key ?? 'inbox');
    const building = countRequests(db, { appSlug, statuses: BOXES[0].statuses });
    const issuesCount = countRequests(db, { appSlug, statuses: ['issue'] });
    const failedCount = countRequests(db, { appSlug, statuses: ['failed'] });
    const settings = getBrainSettings(db, config);
    const usage = getUsageSummary(db, config);
    const shell: AdminShell = { view, appSlug, apps, buildingBy, buildingCount: building, settings, usage };

    if (view === 'builds') return adminPage('Builds · Cerebro', shell, adminBuildsView(current ? [current] : apps));
    if (view === 'settings') return adminPage('Settings · Cerebro', shell, adminSettingsView(settings, usage, apps, query.saved === '1'));

    const box = pickBox(query, building, issuesCount);
    const activeBox = BOXES.find((b) => b.key === box)!;
    const histFilter = HISTORY_FILTERS.find((f) => f.key === query.hist) ?? HISTORY_FILTERS[0];
    const shown = Math.min(Math.max(Number(query.shown) || HISTORY_PAGE, HISTORY_PAGE), 500);
    const statuses = box === 'done' ? histFilter.statuses : activeBox.statuses;
    const total = countRequests(db, { appSlug, statuses });
    const items = listRequests(db, { appSlug, statuses, limit: box === 'done' ? shown : 100 });
    const picked = Number(query.id) ? getRequest(db, Number(query.id)) : null;
    const selected = picked ?? items[0] ?? null;
    const link: AdminLink = {
      app: appSlug,
      box,
      hist: box === 'done' && histFilter.key !== 'all' ? histFilter.key : undefined,
      shown: box === 'done' && shown > HISTORY_PAGE ? shown : undefined,
    };
    const refresh = countRequests(db, { statuses: BOXES[0].statuses }) > 0 ? ADMIN_REFRESH_SEC : undefined;
    const composerOpen = Boolean(draft) || (box !== 'failed' && items.length === 0 && building === 0);

    return adminPage(
      selected ? `#${selected.id} · Cerebro` : 'Console · Cerebro',
      shell,
      html`<div class="inbox ${picked ? 'has-pick' : ''}">
        <section class="inbox-list" aria-label="Requests">
          ${apps.length ? composerPanel(apps, draft?.appSlug ?? appSlug ?? apps[0].slug, composerOpen, draft) : ''}
          <nav class="seg" aria-label="Filter requests">${BOXES.map(
            (b) => html`<a href="${adminHref({ app: appSlug, box: b.key })}" aria-current="${b.key === box ? 'true' : 'false'}">${b.label}${
              b.key === 'building' && building
                ? html`<span class="count quiet">${building}</span>`
                : b.key === 'issues' && issuesCount
                  ? html`<span class="count quiet">${issuesCount}</span>`
                  : b.key === 'failed' && failedCount
                    ? html`<span class="count bad">${failedCount}</span>`
                    : ''
            }</a>`,
          )}</nav>
          ${box === 'done'
            ? html`<nav class="filters" aria-label="Filter finished requests">${HISTORY_FILTERS.map(
                (f) => html`<a href="${adminHref({ app: appSlug, box, hist: f.key === 'all' ? undefined : f.key })}" aria-current="${f.key === histFilter.key ? 'true' : 'false'}">${f.label}</a>`,
              )}</nav>`
            : ''}
          ${items.length
            ? html`<ul class="req-list">${items.map((r) => inboxRow(r, adminHref({ ...link, id: r.id }), r.id === selected?.id))}</ul>`
            : html`<p class="list-empty">${box === 'building' ? 'Nothing is queued or building.' : box === 'issues' ? 'No open GitHub issues.' : box === 'failed' ? 'No failed requests.' : 'No finished requests yet.'}</p>`}
          ${box === 'done' && items.length < total
            ? html`<div class="more-row"><span>Showing ${items.length} of ${total}</span>
                <a class="button secondary small" href="${adminHref({ ...link, shown: shown + HISTORY_PAGE })}">${ICONS.more}Show older</a></div>`
            : ''}
          ${box === 'building' && items.length
            ? html`<p class="list-hint">This page refreshes every ${ADMIN_REFRESH_SEC} s, except while you type.</p>`
            : ''}
          <a class="list-usage" href="${adminHref({ view: 'settings' })}">
            <span>${new Date().toLocaleString('en-US', { month: 'long' })} <strong>$${usage.monthCostUsd.toFixed(2)}</strong> of $${usage.monthlyBudgetUsd.toFixed(0)}</span>
            <span class="meter wide"><span style="width:${usage.monthlyBudgetUsd > 0 ? Math.min(100, Math.round((usage.monthCostUsd / usage.monthlyBudgetUsd) * 100)) : 0}%"></span></span>
            <span>${settings.agent === 'agy' ? settings.agyModel : settings.claudeModel}</span>
          </a>
        </section>
        <article class="inbox-pane" aria-label="${selected ? `Request ${selected.id}` : 'No request selected'}">
          <a class="pane-back" href="${adminHref(link)}">${ICONS.arrowLeft}${activeBox.label}</a>
          ${selected ? requestPane(selected) : html`<div class="pane-empty">${ICONS.check}<p>${box === 'building' ? 'Nothing is queued or building.' : box === 'issues' ? 'No open GitHub issues.' : box === 'failed' ? 'No failed requests.' : 'Nothing here yet. Send a new idea on the left.'}</p></div>`}
        </article>
      </div>`,
      refresh,
    );
  }

  function composerPanel(apps: App[], defaultSlug: string, open: boolean, draft?: ComposerDraft) {
    return html`<details class="composer" ${open ? 'open' : ''}>
      <summary><span class="label">${ICONS.plus}New idea</span>${ICONS.more}</summary>
      <form class="composer-form" method="post" action="/admin/requests">
        ${apps.length > 1
          ? html`<label class="field" for="idea-app">App</label>
              <select id="idea-app" name="app" class="select">${apps.map(
                (a) => html`<option value="${a.slug}" ${a.slug === defaultSlug ? 'selected' : ''}>${a.name}</option>`,
              )}</select>`
          : html`<input type="hidden" name="app" value="${defaultSlug}">`}
        <label class="field" for="idea-text">What should change?</label>
        <textarea id="idea-text" name="text" rows="4" minlength="${MIN_LENGTH}" maxlength="${MAX_LENGTH}" required
          placeholder="Describe the feature or bug fix for main…">${draft?.text ?? ''}</textarea>
        <label class="check-line"><input type="checkbox" name="allowCore" value="on" ${draft?.allowCore ? 'checked' : ''}> Unlock protected core &amp; dependencies</label>
        ${github?.enabled
          ? html`<label class="check-line"><input type="checkbox" name="runDirect" value="on" ${draft?.runDirect ? 'checked' : ''}> Run directly in Cerebro (skip Idea Judge)</label>`
          : ''}
        ${draft ? html`<p class="error" role="alert">${errorMessage(draft.error)}</p>` : ''}
        <button type="submit">${ICONS.send}${github?.enabled ? 'Send idea' : 'Queue idea'}</button>
      </form>
    </details>`;
  }

  app.get<{ Querystring: { app?: string; view?: string; box?: string; hist?: string; shown?: string; id?: string; saved?: string } }>(
    '/admin',
    async (req, reply) => {
      reply.type('text/html; charset=utf-8');
      if (!webSession(req)) {
        return page('Console · Cerebro', loginPage('Cerebro', '/admin', google !== undefined));
      }
      return renderConsole(req.query);
    },
  );

  function adminBar(s: AdminShell) {
    const spent = s.usage.monthCostUsd;
    const budget = s.usage.monthlyBudgetUsd;
    const pct = budget > 0 ? Math.min(100, Math.round((spent / budget) * 100)) : 0;
    const model = s.settings.agent === 'agy' ? s.settings.agyModel : s.settings.claudeModel;
    return html`<header class="admin-bar">
      <div class="admin-bar-row">
        <a class="brand" href="/admin">${BRAND_MARK}Cerebro</a>
        <nav class="views" aria-label="Console sections">${ADMIN_VIEWS.map(
          (v) => html`<a href="${adminHref({ view: v.key, app: s.appSlug })}" aria-current="${v.key === s.view ? 'page' : 'false'}">${v.label}${
            v.key === 'inbox' && s.buildingCount ? html`<span class="count quiet" aria-label="${s.buildingCount} building">${s.buildingCount}</span>` : ''
          }</a>`,
        )}</nav>
        <p class="usage-line">
          <span class="usage-meta">${s.settings.agent} · ${model}</span>
          <a href="${adminHref({ view: 'settings' })}" class="usage-spend"><span class="meter" role="meter" aria-label="Monthly budget used" aria-valuemin="0" aria-valuemax="${budget}" aria-valuenow="${spent.toFixed(2)}"><span style="width:${pct}%"></span></span><strong>$${spent.toFixed(2)}</strong><span class="usage-of">of $${budget.toFixed(0)}</span></a>
        </p>
        <div class="bar-actions">
          <form method="post" action="/logout"><button class="secondary small" aria-label="Sign out">${ICONS.signOut}<span>Sign out</span></button></form>
        </div>
      </div>
      ${s.apps.length > 1 && s.view !== 'settings' ? html`<div class="admin-bar-row sub">${appFilter(s)}</div>` : ''}
    </header>`;
  }

  function appFilter(s: AdminShell) {
    return html`<nav class="app-filter" aria-label="Filter by app"><ul>
      <li><a href="${adminHref({ view: s.view })}" aria-current="${s.appSlug ? 'false' : 'page'}"><span class="app-icon">${ICONS.apps}</span>All apps</a></li>
      ${s.apps.map((a) => {
        const fav = Boolean(a.favorite);
        const active = s.buildingBy.get(a.slug) ?? 0;
        return html`<li>
          <a href="${adminHref({ view: s.view, app: a.slug })}" aria-current="${a.slug === s.appSlug ? 'page' : 'false'}">
            <span class="app-icon">${appPage(a.slug)?.icon ?? ICONS.apps}</span>${a.name}${active
              ? html`<span class="count quiet" aria-label="${active} building">${active}</span>`
              : ''}
          </a>
          <form method="post" action="/admin/apps/${a.slug}/favorite">
            <input type="hidden" name="favorite" value="${fav ? '0' : '1'}">
            <button class="fav ${fav ? 'on' : ''}" aria-pressed="${fav ? 'true' : 'false'}"
              aria-label="${fav ? `Remove ${a.name} from favorites` : `Add ${a.name} to favorites`}">${fav ? ICONS.heartFilled : ICONS.heart}</button>
          </form>
        </li>`;
      })}
    </ul></nav>`;
  }

  function requestTime(r: Request): number {
    return r.finishedAt ?? r.startedAt ?? r.createdAt;
  }

  function inboxRow(r: Request, href: string, selected: boolean) {
    return html`<li><a class="req-row" href="${href}" aria-current="${selected ? 'true' : 'false'}">
      <span class="sn ${r.status}" aria-hidden="true"></span>
      <span class="req-head"><strong>#${r.id} · ${appName(r.appSlug)}</strong><span class="status ${r.status}">${STATUS_LABEL[r.status]}</span></span>
      <span class="req-when">${timeTag(requestTime(r), 'short')}</span>
      <span class="req-text">${plainText(r.text)}</span>
    </a></li>`;
  }

  function runTime(run: string, which: 'first' | 'last') {
    const stamps = run.match(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z/gm) ?? [];
    const stamp = which === 'first' ? stamps[0] : stamps.at(-1);
    return stamp ? timeTag(Date.parse(stamp), 'time') : '';
  }

  function logMessage(text: string) {
    const step = text.match(/^(Preparación|Pruebas|Compilación): (.+)$/);
    return step ? html`${step[1]} <code>${step[2]}</code>` : text;
  }

  function logList(run: string) {
    return html`<ol class="log-list">${parseLog(run).map(
      (e) => html`<li class="${e.kind}">
        ${timeTag(Date.parse(e.at), 'clock')}
        <div class="log-msg">${logMessage(e.text)}${e.detail ? html`<pre class="log-detail">${e.detail}</pre>` : ''}</div>
      </li>`,
    )}</ol>`;
  }

  function logBlock(log: string, open = false) {
    const runs = splitRuns(log);
    const current = runs[runs.length - 1];
    const earlier = runs.slice(0, -1).reverse();
    const entries = parseLog(current).length;
    const lastAt = runTime(current, 'last');
    return html`<details class="log" ${open ? 'open' : ''}>
      <summary>${ICONS.more}Log</summary>
      <div class="log-panel">
        <div class="log-bar">
          <span>${runs.length > 1 ? `Run ${runs.length} · ` : ''}${entries} ${entries === 1 ? 'step' : 'steps'}${lastAt ? html`, last at ${lastAt}` : ''}</span>
          <button type="button" class="secondary copy" data-log="${current}" aria-label="Copy this run's log"
            onclick="var b = this; navigator.clipboard.writeText(b.dataset.log).then(function () { b.lastChild.textContent = 'Copied'; setTimeout(function () { b.lastChild.textContent = 'Copy'; }, 2000); });">${ICONS.copy}<span>Copy</span></button>
        </div>
        ${logList(current)}
      </div>
      ${earlier.length
        ? html`<details class="earlier"><summary>${ICONS.more}Earlier runs (${earlier.length})</summary>
            ${earlier.map(
              (run, i) => html`<p class="run-label">Run ${runs.length - 1 - i}, started at ${runTime(run, 'first')}</p>
                <div class="log-panel">${logList(run)}</div>`,
            )}
          </details>`
        : ''}
    </details>`;
  }

  function appName(slug: string): string {
    return getApp(db, slug)?.name ?? slug;
  }

  function requestFacts(r: Request) {
    const appInfo = getApp(db, r.appSlug);
    const facts: [string, unknown][] = [['Branch', appInfo?.branch ?? 'main']];
    if (r.issueNumber && r.issueUrl) {
      facts.push(['GitHub Issue', html`<a href="${r.issueUrl}" target="_blank" rel="noopener noreferrer">#${r.issueNumber}</a>`]);
    }
    facts.push(['Requested', timeTag(r.createdAt, 'date')]);
    if (r.finishedAt) facts.push(['Finished', timeTag(r.finishedAt, 'date')]);
    const attempt = [...r.log.matchAll(/Intento (\d+)\/(\d+)/g)].at(-1);
    if (attempt) facts.push(['Attempt', `${attempt[1]} of ${attempt[2]}`]);
    const spent = requestUsage(db, r.id);
    if (spent.runs) facts.push(['Agent cost', `$${spent.costUsd.toFixed(2)} · ${spent.runs} ${spent.runs === 1 ? 'run' : 'runs'}`]);
    const build = r.status === 'built' ? buildForRequest(db, r.id) : null;
    if (build) facts.push(['Build', html`v${build.versionCode} · ${build.commitSha.slice(0, 7)} · <a href="/admin/builds/${build.id}/apk">Download APK</a>`]);
    return html`<dl class="req-facts">${facts.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>`;
  }

  function requestPane(r: Request) {
    const showLog = r.status === 'approved' || r.status === 'running' || r.status === 'failed';
    return html`<div class="pane-body">
        <div class="pane-head">
          <h1 class="pane-title">${r.text}</h1>
          <p class="pane-meta"><span class="status ${r.status}">${STATUS_LABEL[r.status]}</span>
            <span>#${r.id} · ${appName(r.appSlug)} · by ${r.authorName ?? 'system'}${r.forced ? ' · core unlocked' : ''}</span></p>
        </div>
        ${requestFacts(r)}
        ${r.reason
          ? html`<section class="ai-note"><h2>${r.kind === 'change' ? 'What the AI says' : 'Note'}</h2><p class="note-text">${richText(r.reason)}</p></section>`
          : ''}
        ${r.log ? logBlock(r.log, showLog) : ''}
      </div>
      ${decisionBar(r)}`;
  }

  function decisionBar(r: Request) {
    const parts = [
      isRunnableLocally(r) ? runLocalDecision(r) : '',
      isRetryableRequest(r) ? retryDecision(r) : '',
      isForceableRequest(r) ? forceDecision(r) : '',
      isCancellableRequest(r) ? cancelDecision(r) : '',
      r.status === 'approved' || r.status === 'running'
        ? html`<p class="decision-wait">${r.status === 'running' ? 'Building now.' : 'Queued.'} This page refreshes every ${ADMIN_REFRESH_SEC} s, except while you type.</p>`
        : '',
    ].filter(Boolean);
    if (!parts.length) return '';
    return html`<div class="decision-bar">${parts}</div>`;
  }

  function runLocalDecision(r: Request) {
    return html`<div class="decision">
      <div class="decision-text">
        <strong>Run #${r.id} directly in Cerebro?</strong>
        <span>Moves this GitHub Issue into Cerebro’s local worker right now (bypassing Idea Judge / Orca) and labels the issue as handled by Cerebro.</span>
      </div>
      <div class="decision-actions">
        <form method="post" action="/admin/requests/${r.id}/run-local">
          <button>${ICONS.bolt}Run in Cerebro</button>
        </form>
      </div>
    </div>`;
  }

  function retryDecision(r: Request) {
    return html`<div class="decision">
      <div class="decision-text">
        <strong>Retry #${r.id}?</strong>
        <span>Queues it again with the current rules, without unlocking the protected core or dependencies.</span>
      </div>
      <div class="decision-actions">
        <form method="post" action="/admin/requests/${r.id}/retry">
          <button class="secondary">${ICONS.undo}Retry #${r.id}</button>
        </form>
      </div>
    </div>`;
  }

  function cancelDecision(r: Request) {
    const running = r.status === 'running';
    const isIssue = r.status === 'issue';
    return html`<details class="confirm force"><summary>
        <span class="decision-text"><strong>${running ? `Abort #${r.id}?` : isIssue ? `Discard #${r.id}?` : `Cancel #${r.id}?`}</strong>
          <span>${running ? 'Stops the active agent/build process immediately and marks this request as discarded.' : isIssue ? 'Marks this idea discarded and closes its GitHub Issue.' : 'Removes this queued request before the worker starts it.'}</span></span>
        <span class="button danger">${ICONS.x}${running ? `Abort #${r.id}…` : isIssue ? `Discard #${r.id}…` : `Cancel #${r.id}…`}</span></summary>
      <p>${running ? `This kills the running agent/build process immediately and marks #${r.id} as discarded so no more quota is spent.` : isIssue ? `This marks #${r.id} as discarded and closes GitHub Issue #${r.issueNumber ?? ''}.` : `This removes #${r.id} from the queue and marks it as discarded.`}</p>
      <form method="post" action="/admin/requests/${r.id}/cancel">
        <button class="danger">${ICONS.x}${running ? `Confirm abort #${r.id}` : isIssue ? `Confirm discard #${r.id}` : `Confirm cancel #${r.id}`}</button>
      </form>
    </details>`;
  }

  function forceDecision(r: Request) {
    return html`<details class="confirm force"><summary>
        <span class="decision-text"><strong>Force #${r.id}?</strong>
          <span>Builds it again with the protected core, dependencies and Android permissions unlocked, publishing to main once the sandbox tests pass.</span></span>
        <span class="button danger">${ICONS.bolt}Force #${r.id}…</span></summary>
      <p>This runs the agent again with protected files unlocked and publishes to main if the sandbox tests pass. A revert undoes it.</p>
      <form method="post" action="/admin/requests/${r.id}/force">
        <div class="decision-field" style="margin-bottom:10px">
          <label for="force-notes-${r.id}">Extra comments / clarifications (optional)</label>
          <textarea id="force-notes-${r.id}" name="notes" rows="3" maxlength="600" placeholder="Add context or clarify how to handle Cerebro’s feedback…"></textarea>
        </div>
        <button class="danger">${ICONS.bolt}Force #${r.id}</button>
      </form>
    </details>`;
  }

  function adminBuildsView(apps: App[]) {
    return html`<div class="view">
      <div class="view-head">
        <h1>Builds</h1>
        <p>Every app publishes directly from its main branch. A revert creates a new commit and a new APK; history is never rewritten.</p>
      </div>
      ${apps.map(appBuilds)}
    </div>`;
  }

  function appBuilds(a: App) {
    const builds = listBuilds(db, a.slug, 20);
    return html`<section class="build-app" aria-labelledby="builds-${a.slug}">
      <h2 id="builds-${a.slug}"><span class="app-icon">${appPage(a.slug)?.icon ?? ICONS.apps}</span>${a.name}</h2>
      ${builds.length
        ? html`<section class="branch-card">
            <header class="branch-head">
              <div><h3>${a.branch}</h3><span>Published APK</span></div>
              <a class="button" href="/admin/builds/${builds[0].id}/apk">${ICONS.download}Download v${builds[0].versionCode}</a>
            </header>
            <ol class="timeline">${builds.slice(0, 10).map(
              (b, i) => html`<li class="build-row">
                <span class="node ${i === 0 ? 'in' : ''}" aria-hidden="true"></span>
                <div class="build-info">
                  <p class="build-title">${buildSummary(b)}</p>
                  <p class="build-meta">v${b.versionCode} · ${b.commitSha.slice(0, 7)} · ${timeTag(b.createdAt, 'date')}
                    ${i === 0 ? html` <span class="pill-in">current</span>` : ''}</p>
                </div>
                <div class="build-actions">
                  ${i === 0 ? '' : html`<a class="button secondary small" href="/admin/builds/${b.id}/apk" aria-label="Download v${b.versionCode} APK">${ICONS.download}v${b.versionCode}</a>`}
                  <form method="post" action="/admin/builds/${b.id}/revert"
                    onsubmit="return confirm('Revert v${b.versionCode} on ${a.branch}? This makes a new commit and a new APK.')">
                    <button class="secondary small">${ICONS.undo}Revert v${b.versionCode}</button></form>
                </div>
              </li>`,
            )}</ol>
          </section>`
        : html`<p class="muted">No builds yet.</p>`}
    </section>`;
  }

  function adminSettingsView(
    settings: ReturnType<typeof getBrainSettings>,
    usage: ReturnType<typeof getUsageSummary>,
    apps: App[],
    saved: boolean,
  ) {
    const pct =
      usage.monthlyBudgetUsd > 0 ? Math.min(100, Math.round((usage.monthCostUsd / usage.monthlyBudgetUsd) * 100)) : 0;
    const claudeModels = allowedClaudeModels(config);
    const agyModels = allowedAgyModels(config);
    const geminiLiveModels = allowedGeminiLiveModels(config);
    const efforts: AgyConfig['effort'][] = ['low', 'medium', 'high', 'xhigh'];
    const geminiVoices = allowedGeminiVoices(config);
    const overrideConfigJson = JSON.stringify({
      defaultAgent: settings.agent,
      defaults: { claude: settings.claudeModel, agy: settings.agyModel },
      models: { claude: claudeModels, agy: agyModels },
    }).replaceAll('<', '\\u003c');
    const option = (value: string, label: string, selected: boolean) =>
      html`<option value="${value}" ${selected ? 'selected' : ''}>${label}</option>`;
    const breakdown = (title: string, rows: { key: string; runs: number; costUsd: number }[]) =>
      html`<table class="usage-table">
        <thead><tr><th scope="col">${title}</th><th scope="col">Runs</th><th scope="col">Cost</th></tr></thead>
        <tbody>${rows.map((x) => html`<tr><th scope="row">${x.key}</th><td>${x.runs}</td><td>$${x.costUsd.toFixed(2)}</td></tr>`)}</tbody>
      </table>`;
    return html`<div class="view">
      <div class="view-head">
        <h1>Settings</h1>
        <p>Which agent builds your requests, what it may spend and how the Brain calls you.</p>
      </div>

      <section class="panel" aria-labelledby="usage-title">
        <div class="usage-head">
          <h2 id="usage-title">Usage</h2>
          <span class="muted">All-time: $${usage.totalCostUsd.toFixed(2)} in ${usage.totalRuns} runs</span>
        </div>
        <p class="usage-month"><strong>$${usage.monthCostUsd.toFixed(2)}</strong> spent this month in ${usage.monthRuns} ${usage.monthRuns === 1 ? 'run' : 'runs'}.
          Remaining: $${usage.remainingBudgetUsd.toFixed(2)} of $${usage.monthlyBudgetUsd.toFixed(2)}.</p>
        <span class="meter wide" role="meter" aria-label="Monthly budget used" aria-valuemin="0" aria-valuemax="${usage.monthlyBudgetUsd}" aria-valuenow="${usage.monthCostUsd.toFixed(2)}"><span style="width:${pct}%"></span></span>
        ${usage.byAgent.length || usage.byApp.length
          ? html`<div class="usage-split">${usage.byAgent.length ? breakdown('Agent', usage.byAgent) : ''}${usage.byApp.length ? breakdown('App', usage.byApp) : ''}</div>`
          : ''}
      </section>

      <form method="post" action="/admin/config" class="settings-form" id="config">
        ${saved ? html`<p class="notice" role="status">${ICONS.check}Settings saved.</p>` : ''}
        <section class="panel settings-group" aria-labelledby="agent-title">
          <div class="group-head">
            <h2 id="agent-title">Coding agent</h2>
            <p>Writes the code for every request.</p>
          </div>
          <fieldset class="choices">
            <legend class="sr-only">Coding agent</legend>
            <label class="choice"><input type="radio" name="agent" value="claude" ${settings.agent === 'claude' ? 'checked' : ''}>
              <span><strong>Claude Code</strong><span>Anthropic models, with a spending cap on every run.</span></span></label>
            <label class="choice"><input type="radio" name="agent" value="agy" ${settings.agent === 'agy' ? 'checked' : ''}>
              <span><strong>Antigravity CLI</strong><span>Gemini or Claude models, with an effort level.</span></span></label>
          </fieldset>
          <div class="form-grid agent-fields claude-only">
            <label>Model
              <select name="claudeModel">${claudeModels.map((m) => option(m, m, settings.claudeModel === m))}</select>
            </label>
            <label>Max USD per run
              <input name="claudeMaxBudgetUsd" type="number" step="0.5" min="0.5" value="${settings.claudeMaxBudgetUsd}">
            </label>
          </div>
          <div class="form-grid agent-fields agy-only">
            <label>Model
              <select name="agyModel">${agyModels.map((m) => option(m, m, settings.agyModel === m))}</select>
            </label>
            <label>Effort
              <select name="agyEffort">${efforts.map((e) => option(e, e, settings.agyEffort === e))}</select>
            </label>
            <label>Timeout (min)
              <input name="agyTimeoutMinutes" type="number" step="1" min="${MIN_AGY_TIMEOUT_MINUTES}" max="${MAX_AGY_TIMEOUT_MINUTES}" value="${settings.agyTimeoutMinutes}">
            </label>
          </div>
          <div class="form-grid agent-fields">
            <label>Max attempts per request
              <input name="maxAttempts" type="number" step="1" min="${MIN_MAX_ATTEMPTS}" max="${MAX_MAX_ATTEMPTS}" value="${settings.maxAttempts}">
            </label>
          </div>
        </section>

        <section class="panel settings-group" aria-labelledby="budget-title">
          <div class="group-head">
            <h2 id="budget-title">Monthly budget</h2>
            <p>$${usage.monthCostUsd.toFixed(2)} spent so far this month.</p>
          </div>
          <div class="form-grid">
            <label>Budget (USD)
              <input name="monthlyBudgetUsd" type="number" step="5" min="0" value="${settings.monthlyBudgetUsd}">
            </label>
          </div>
        </section>

        <section class="panel settings-group" aria-labelledby="calls-title">
          <div class="group-head">
            <h2 id="calls-title">Calls and notifications</h2>
            <p><span class="status ${config.voice.geminiApiKey ? 'built' : ''}">Voice calls ${config.voice.geminiApiKey ? 'on' : 'off'}</span>
              <span class="status ${push?.enabled ? 'built' : ''}">Push ${push?.enabled ? 'on' : 'off'}</span></p>
          </div>
          <div class="form-grid">
            <label>When a build is ready
              <select name="ringOnBuilt">
                ${option('1', 'Ring call (FCM)', settings.ringOnBuilt)}
                ${option('0', 'Silent notification', !settings.ringOnBuilt)}
              </select>
            </label>
            <label>When a build fails or is discarded
              <select name="ringOnFail">
                ${option('1', 'Ring call (FCM)', settings.ringOnFail)}
                ${option('0', 'Off', !settings.ringOnFail)}
              </select>
            </label>
            <label>Gemini Live model
              <select name="geminiLiveModel">${geminiLiveModels.map((m) => option(m, m, settings.geminiLiveModel === m))}</select>
            </label>
            <label>Gemini voice
              <select name="geminiVoice">${geminiVoices.map((v) => option(v, v, settings.geminiVoice === v))}</select>
            </label>
          </div>
        </section>

        <div class="settings-save"><button type="submit">${ICONS.check}Save settings</button></div>
      </form>

      ${apps.length
        ? html`<section class="panel" aria-labelledby="overrides-title">
            <h2 id="overrides-title">Per-app overrides</h2>
            <p class="muted">Use a different agent or model for one app. Empty fields inherit the settings above.</p>
            <div class="overrides">${apps.map((a) => {
              const ov = getAppSettingsOverride(db, a.slug);
              const eff = resolveAppSettings(db, config, a.slug);
              const rowModels = eff.agent === 'agy' ? agyModels : claudeModels;
              const inheritedModel = eff.agent === 'agy' ? settings.agyModel : settings.claudeModel;
              const selectedOverrideModel = ov.model && rowModels.includes(ov.model) ? ov.model : '';
              return html`<form method="post" action="/admin/apps/${encodeURIComponent(a.slug)}/config" class="ov-row">
                <div class="ov-app"><span class="app-icon">${appPage(a.slug)?.icon ?? ICONS.apps}</span><span><strong>${a.name}</strong><span class="ov-now">Now: ${eff.agent} · ${eff.agent === 'agy' ? eff.agyModel : eff.claudeModel}</span></span></div>
                <label>Agent
                  <select name="agent" data-ov-agent>
                    ${option('', `Inherit (${settings.agent})`, !ov.agent)}
                    ${option('claude', 'claude', ov.agent === 'claude')}
                    ${option('agy', 'agy', ov.agent === 'agy')}
                  </select>
                </label>
                <label>Model override
                  <select name="model" data-ov-model>
                    ${option('', `Inherit (${inheritedModel})`, !selectedOverrideModel)}
                    ${rowModels.map((m) => option(m, m, selectedOverrideModel === m))}
                  </select>
                </label>
                <button type="submit" class="secondary">Save ${a.name}</button>
              </form>`;
            })}</div>
            ${raw(`<script>(function(){var cfg=${overrideConfigJson};document.querySelectorAll('.ov-row').forEach(function(row){var agentEl=row.querySelector('[data-ov-agent]');var modelEl=row.querySelector('[data-ov-model]');if(!agentEl||!modelEl)return;agentEl.addEventListener('change',function(){var eff=agentEl.value||cfg.defaultAgent;var list=cfg.models[eff]||[];var prev=modelEl.value;modelEl.textContent='';var inh=document.createElement('option');inh.value='';inh.textContent='Inherit ('+(cfg.defaults[eff]||'')+')';modelEl.appendChild(inh);list.forEach(function(m){var o=document.createElement('option');o.value=m;o.textContent=m;modelEl.appendChild(o);});modelEl.value=list.indexOf(prev)!==-1?prev:'';});});})();</script>`)}
          </section>`
        : ''}
      ${footer()}
    </div>`;
  }

  app.post('/admin/requests', async (req, reply) => {
    const s = webSession(req);
    if (!s) return reply.code(403).send('Forbidden');
    const body = (req.body ?? {}) as { app?: unknown; text?: unknown; allowCore?: unknown; runDirect?: unknown };
    const slug = String(body.app ?? '');
    const text = String(body.text ?? '');
    const allowCore = body.allowCore === 'on';
    const runDirect = body.runDirect === 'on';
    if (!getApp(db, slug)) return reply.code(404).send('App not found');
    const res = await submitOwnerRequest(slug, text, {
      allowCore,
      mode: runDirect ? 'direct' : undefined,
      authorEmail: s.email,
      authorName: s.name,
    });
    if (!res.ok) {
      return reply
        .code(400)
        .type('text/html; charset=utf-8')
        .send(renderConsole({ app: slug }, { appSlug: slug, text, allowCore, runDirect, error: res.error }));
    }
    const targetBox: AdminBox = res.request.status === 'issue' ? 'issues' : 'building';
    return reply.redirect(adminHref({ app: slug, box: targetBox, id: res.request.id }), 303);
  });

  for (const favRoute of ['/admin/apps/:slug/favorite', '/apks/:slug/favorite']) {
    app.post<{ Params: { slug: string } }>(favRoute, async (req, reply) => {
      if (!webSession(req)) return reply.code(403).send('Forbidden');
      const body = (req.body ?? {}) as { favorite?: unknown };
      setFavorite(db, req.params.slug, body.favorite === '1');
      return reply.redirect(`/admin?app=${encodeURIComponent(req.params.slug)}`, 303);
    });
  }

  app.post('/admin/config', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const pickAllowed = (value: unknown, allowed: readonly string[]): string | undefined => {
      const clean = typeof value === 'string' ? value.trim() : '';
      return clean && allowed.includes(clean) ? clean : undefined;
    };
    const agent: AgentKind | undefined = body.agent === 'agy' ? 'agy' : body.agent === 'claude' ? 'claude' : undefined;
    const effortRaw = String(body.agyEffort ?? '');
    const agyEffort: AgyConfig['effort'] | undefined =
      effortRaw === 'none' ||
      effortRaw === 'low' ||
      effortRaw === 'medium' ||
      effortRaw === 'high' ||
      effortRaw === 'xhigh' ||
      effortRaw === 'max'
        ? effortRaw
        : undefined;
    saveBrainSettings(db, {
      agent,
      claudeModel: pickAllowed(body.claudeModel, allowedClaudeModels(config)),
      claudeMaxBudgetUsd: body.claudeMaxBudgetUsd !== undefined ? Number(body.claudeMaxBudgetUsd) : undefined,
      agyModel: pickAllowed(body.agyModel, allowedAgyModels(config)),
      agyEffort,
      agyTimeoutMinutes: body.agyTimeoutMinutes !== undefined ? Number(body.agyTimeoutMinutes) : undefined,
      maxAttempts: body.maxAttempts !== undefined ? Number(body.maxAttempts) : undefined,
      monthlyBudgetUsd: body.monthlyBudgetUsd !== undefined ? Number(body.monthlyBudgetUsd) : undefined,
      ringOnBuilt: body.ringOnBuilt === '1' ? true : body.ringOnBuilt === '0' ? false : undefined,
      ringOnFail: body.ringOnFail === '1' ? true : body.ringOnFail === '0' ? false : undefined,
      geminiLiveModel: pickAllowed(body.geminiLiveModel, allowedGeminiLiveModels(config)),
      geminiVoice: pickAllowed(body.geminiVoice, allowedGeminiVoices(config)),
    });
    return reply.redirect('/admin?view=settings&saved=1#config', 303);
  });

  app.post<{ Params: { slug: string } }>('/admin/apps/:slug/config', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const agent = body.agent === 'agy' ? 'agy' : body.agent === 'claude' ? 'claude' : null;
    const effectiveAgent = agent ?? getBrainSettings(db, config).agent;
    const allowedModels = effectiveAgent === 'agy' ? allowedAgyModels(config) : allowedClaudeModels(config);
    const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
    const model = rawModel && allowedModels.includes(rawModel) ? rawModel : null;
    saveAppSettingsOverride(db, req.params.slug, { agent, model });
    return reply.redirect('/admin?view=settings&saved=1#config', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/force', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const id = Number(req.params.id);
    const notes = String((req.body as { notes?: unknown } | undefined)?.notes ?? '').trim();
    if (forceRequest(db, id, { notes })) {
      appendLog(db, id, notes ? `${FORCED_LOG_LINE} (${notes.slice(0, 140)})` : FORCED_LOG_LINE);
      wakeWorker?.();
    }
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/retry', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const id = Number(req.params.id);
    if (retryRequestById(db, id)) {
      appendLog(db, id, 'Reencolada por el dueño.');
      wakeWorker?.();
      return reply.redirect(adminHref({ box: 'building', id }), 303);
    }
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/run-local', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const id = Number(req.params.id);
    if (Number.isInteger(id) && (await runOwnerRequestLocally(id))) {
      return reply.redirect(adminHref({ box: 'building', id }), 303);
    }
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/cancel', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const id = Number(req.params.id);
    const target = Number.isInteger(id) ? getRequest(db, id) : null;
    if (target && isCancellableRequest(target) && (await cancelOwnerRequest(id, 'Cancelada por el dueño.'))) {
      return reply.redirect(adminHref({ box: 'done', id }), 303);
    }
    return reply.redirect('/admin', 303);
  });

  app.get<{ Params: { id: string } }>('/admin/builds/:id/apk', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const b = getBuild(db, Number(req.params.id));
    const file = b ? path.join(config.apksDir, b.appSlug, b.apkFile) : '';
    if (!b || !fs.existsSync(file)) return reply.code(404).send('The APK file of this build is not on the server.');
    reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="${b.appSlug}-v${b.versionCode}.apk"`)
      .header('cache-control', 'no-store');
    return reply.send(fs.createReadStream(file));
  });

  app.post<{ Params: { id: string } }>('/admin/builds/:id/revert', async (req, reply) => {
    if (!webSession(req)) return reply.code(403).send('Forbidden');
    const b = getBuild(db, Number(req.params.id));
    if (b) {
      createRevertRequest(db, b);
      wakeWorker?.();
    }
    return reply.redirect('/admin', 303);
  });

  return app;
}

function loginPage(title: string, next: string, enabled: boolean) {
  return html`
    <header class="topbar"><a class="brand" href="/">${BRAND_MARK}Cerebro</a></header>
    <h1>${title}</h1>
    <div class="card">
      <p class="muted">Only Google accounts in the whitelist can sign in.</p>
      ${enabled ? signInButton(next) : html`<p class="error">Google sign-in is not configured.</p>`}
    </div>`;
}
