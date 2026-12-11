import fs from 'node:fs';
import path from 'node:path';

import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { WebSocketServer } from 'ws';

import type { AgentKind, AgyConfig, Config } from './config.ts';
import { isAdminEmail } from './config.ts';
import type { Db } from './db.ts';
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
import type { GoogleAuth, GoogleIdentity } from './google.ts';
import { authorizeUrl } from './google.ts';
import type { App, Build, Request, RequestStatus } from './store.ts';
import {
  appendLog,
  appsForUser,
  countRequests,
  favoriteApps,
  setFavorite,
  buildForRequest,
  createRequest,
  createRevertRequest,
  decideRequest,
  decideReview,
  finishVoiceCall,
  forceRequest,
  getApp,
  getAppSettingsOverride,
  getBrainSettings,
  getBuild,
  getRequest,
  getUsageSummary,
  getUser,
  getVoiceCall,
  grantApps,
  latestBuildFor,
  latestBuildOn,
  listApps,
  listBuilds,
  listRequests,
  listVoiceCallsForUserApp,
  awaitsBranchCarry,
  isUserBranch,
  queueBranchSync,
  requestUsage,
  resolveAppSettings,
  retryBranchCarry,
  saveAppSettingsOverride,
  saveBrainSettings,
  upsertGoogleUser,
  upsertPushToken,
  userBranch,
  userCanUseApp,
} from './store.ts';
import type { PushNotifier } from './push/fcm.ts';
import { runVoiceCallSession } from './voice/callSession.ts';
import type { GeminiLiveConnector } from './voice/geminiLive.ts';
import { appPage } from './web/catalog.ts';
import { errorMessage, flagLabel } from './web/copy.ts';
import { FAVICON_SVG, ICONS } from './web/icons.ts';
import type { Raw } from './web/html.ts';
import {
  API_STATUS_LABEL,
  FORCED_LOG_LINE,
  RETRY_LOG_PREFIX,
  STATUS_LABEL,
  USER_STATUS_LABEL,
  capitalizeFirst,
  html,
  page,
  parseLog,
  plainText,
  raw,
  renderDiff,
  richText,
  richTextRows,
  splitRuns,
  timeTag,
} from './web/html.ts';
import { BRAND_MARK, appDetailPage, footer, landingPage, privacyPage, signInButton } from './web/landing.ts';
import { MAX_LENGTH, MIN_LENGTH, moderate } from './worker/moderation.ts';
import { createAnthropicSafetyClassifier } from './worker/safetyClassifier.ts';
import type { SafetyClassifier } from './worker/safetyClassifier.ts';

const FONTS_DIR = path.join(import.meta.dirname, '..', 'public', 'fonts');
const SESSION_COOKIE = 'cb_session';
const OAUTH_COOKIE = 'cb_oauth';
const OAUTH_COOKIE_PATH = '/auth/google';
const LOGIN_NEXT = ['/apks', '/admin'];
const DOWNLOAD_ICON = raw(
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/></svg>',
);
const GLOBE_ICON = raw(
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>',
);
const PLUS_ICON = raw(
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
);
const CROSS_ICON = raw(
  '<svg width="10" height="10" viewBox="0 0 10 10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6"/></svg>',
);
const SEED_BRANCH = raw(
  '<svg width="40" height="56" viewBox="0 0 40 56" fill="none" stroke-linecap="round" aria-hidden="true" style="flex:none"><path d="M8 2v52" stroke="var(--fg)" stroke-width="3"/><path d="M8 16c0 10 22 6 22 18v20" stroke="var(--branch)" stroke-width="3" stroke-dasharray="4 6"/><circle cx="30" cy="46" r="5" fill="var(--bg)" stroke="var(--branch)" stroke-width="2.5"/></svg>',
);
const ADMIN_REFRESH_SEC = 10;
const NOTE_ROWS = 3;

function aiNote(text: string | null) {
  if (!text) return '';
  const body = html`<p class="note-text">${richText(text)}</p>`;
  if (richTextRows(text) <= NOTE_ROWS) return html`<div class="note">${body}</div>`;
  return html`<div class="note clamp">${body}<details class="more-text"><summary>${ICONS.more}<span class="more">Show more</span><span class="less">Show less</span></summary></details></div>`;
}

export interface ServerDeps {
  config: Config;
  db: Db;
  google?: GoogleAuth;
  safetyClassifier?: SafetyClassifier;
  push?: PushNotifier;
  geminiConnector?: GeminiLiveConnector;
  wakeWorker?: () => void;
}

type LoginOutcome = { ok: true; token: string; userId: number; userName: string } | { ok: false; status: number; error: string };

// ------------------------------------------------------------- helpers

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
  return r.kind === 'change' && (r.status === 'failed' || r.status === 'discarded' || r.status === 'rejected');
}

function requestJson(db: Db, r: Request, admin = false) {
  return {
    id: r.id,
    kind: r.kind,
    text: r.text,
    status: r.status,
    statusLabel: API_STATUS_LABEL[r.status] ?? r.status,
    reason: r.reason ? plainText(r.reason) : r.reason,
    createdAt: r.createdAt,
    finishedAt: r.finishedAt,
    forceable: admin && isForceableRequest(r),
    build: buildJson(buildForRequest(db, r.id)),
  };
}

function appJson(db: Db, a: App, uid: number) {
  return { slug: a.slug, name: a.name, latest: buildJson(latestBuildFor(db, a, uid)) };
}

// -------------------------------------------------------------- server

export function buildServer({ config, db, google, safetyClassifier, push, geminiConnector, wakeWorker }: ServerDeps): FastifyInstance {
  const classifier = safetyClassifier ?? createAnthropicSafetyClassifier('', config.classifierModel);
  const app = Fastify({ trustProxy: config.trustProxy, logger: false, bodyLimit: 64 * 1024 });
  const voiceWss = new WebSocketServer({ noServer: true });

  async function submitUserRequest(uid: number, slug: string, text: string, opts?: { allowCore?: boolean }) {
    const pre = moderate(text);
    if (pre.reject) return { ok: false as const, error: pre.reject };
    if (isAdminEmail(config, getUser(db, uid)?.email)) {
      const allowCore = opts?.allowCore === true;
      const created = createRequest(db, uid, slug, text, Date.now(), {
        status: 'approved',
        forced: allowCore,
        reviewOk: allowCore,
      });
      if (created.ok) wakeWorker?.();
      return created;
    }
    const effective = resolveAppSettings(db, config, slug);
    if (!effective.autoApprove) {
      return createRequest(db, uid, slug, text);
    }
    const targetApp = getApp(db, slug);
    const verdict = await classifier.classify({
      appName: targetApp?.name ?? slug,
      text: text.trim(),
      flags: pre.flags,
    });
    if (verdict.verdict === 'block') {
      return createRequest(db, uid, slug, text, Date.now(), {
        status: 'rejected',
        reason: verdict.reason || 'Rechazada automáticamente por el filtro de seguridad.',
        extraFlags: ['bloqueada por filtro de seguridad'],
      });
    }
    if (verdict.verdict === 'review') {
      const created = createRequest(db, uid, slug, text, Date.now(), {
        status: 'pending',
        extraFlags: verdict.reason ? [verdict.reason] : ['requiere revisión manual'],
      });
      if (created.ok) {
        void push?.notifyRequestEvent({
          userId: uid,
          appSlug: slug,
          requestId: created.request.id,
          event: 'review',
          reason: verdict.reason || 'Tu solicitud requiere revisión manual.',
        });
      }
      return created;
    }
    const created = createRequest(db, uid, slug, text, Date.now(), { status: 'approved' });
    if (created.ok) wakeWorker?.();
    return created;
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
    if (portalUser(req) !== null) return reply.redirect('/apks', 303);
    return reply.type('text/html; charset=utf-8').send(page('Cerebro', landingPage(google !== undefined), { bodyClass: 'landing' }));
  });

  for (const route of ['/privacy', '/privacidad']) {
    app.get(route, async (req, reply) =>
      reply
        .type('text/html; charset=utf-8')
        .send(page('Privacy · Cerebro', privacyPage(google !== undefined, portalUser(req) !== null), { bodyClass: 'landing' })),
    );
  }

  app.get<{ Params: { slug: string } }>('/apps/:slug', async (req, reply) => {
    const info = appPage(req.params.slug);
    const a = getApp(db, req.params.slug);
    if (!info || !a) {
      return reply.code(404).type('text/html; charset=utf-8').send(page('Cerebro', html`<div class="card">That app does not exist. <a href="/">Go back</a></div>`));
    }
    const hasBuild = !!latestBuildOn(db, a.slug, a.branch);
    const body = appDetailPage(info, hasBuild, google !== undefined, portalUser(req) !== null);
    return reply.type('text/html; charset=utf-8').send(page(`${info.name} · Cerebro`, body, { bodyClass: 'landing' }));
  });

  app.get<{ Params: { slug: string } }>('/apps/:slug/apk', async (req, reply) => {
    const a = getApp(db, req.params.slug);
    const b = a && appPage(a.slug) ? latestBuildOn(db, a.slug, a.branch) : null;
    const file = a && b ? path.join(config.apksDir, a.slug, b.apkFile) : '';
    if (!a || !b || !fs.existsSync(file)) return reply.code(404).send('There is no published APK of this app yet.');
    reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="${a.slug}.apk"`)
      .header('cache-control', 'no-store');
    return reply.send(fs.createReadStream(file));
  });

  /** User id from the API bearer token, or a 401. */
  function apiUser(req: FastifyRequest, reply: FastifyReply): number | null {
    const s = getSession(db, bearer(req));
    if (!s?.userId) {
      reply.code(401).send({ error: 'Sesión vencida. Vuelve a entrar.' });
      return null;
    }
    return s.userId;
  }

  function allowedApp(uid: number, slug: string, reply: FastifyReply): App | null {
    const a = getApp(db, slug);
    if (!a || !userCanUseApp(db, uid, slug)) {
      reply.code(404).send({ error: 'Esa app no existe o tu cuenta no tiene acceso.' });
      return null;
    }
    return a;
  }

  // ------------------------------------------------------------ API

  function blockedError(ip: string): string | null {
    const wait = retryAfterSeconds(db, ip);
    return wait > 0 ? `Demasiados intentos. Espera ${Math.ceil(wait / 60)} min.` : null;
  }

  /** Signs in (or signs up) a verified Google identity and opens a brain session. */
  function startSession(identity: GoogleIdentity, appSlug: string | null): LoginOutcome {
    const admin = isAdminEmail(config, identity.email);
    const res = upsertGoogleUser(db, identity, admin);
    if (!res.ok) {
      return res.error === 'disabled'
        ? { ok: false, status: 403, error: 'Tu cuenta está desactivada.' }
        : { ok: false, status: 409, error: 'La cuenta de admin todavía no está vinculada: ejecuta user:link en el servidor.' };
    }
    if (appSlug && getApp(db, appSlug)) grantApps(db, res.user.id, [appSlug]);
    const token = createSession(db, res.user.id, admin, config.sessionDays);
    return { ok: true, token, userId: res.user.id, userName: res.user.name };
  }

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
    const res = startSession(identity, appSlug);
    if (!res.ok) return reply.code(res.status).send({ error: res.error });
    return {
      token: res.token,
      user: { name: res.userName },
      apps: appsForUser(db, res.userId).map((a) => appJson(db, a, res.userId)),
    };
  });

  app.get('/api/apps', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    return { apps: appsForUser(db, uid).map((a) => appJson(db, a, uid)) };
  });

  app.get<{ Params: { slug: string } }>('/api/apps/:slug/requests', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    if (!allowedApp(uid, req.params.slug, reply)) return reply;
    const admin = isAdminEmail(config, getUser(db, uid)?.email);
    return {
      requests: listRequests(db, { userId: uid, appSlug: req.params.slug, limit: 20 }).map((r) => requestJson(db, r, admin)),
    };
  });

  app.post<{ Params: { slug: string } }>('/api/apps/:slug/requests', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    if (!allowedApp(uid, req.params.slug, reply)) return reply;
    const text = String((req.body as { text?: unknown } | undefined)?.text ?? '');
    const res = await submitUserRequest(uid, req.params.slug, text);
    if (!res.ok) return reply.code(400).send({ error: res.error });
    const admin = isAdminEmail(config, getUser(db, uid)?.email);
    return reply.code(201).send({ request: requestJson(db, res.request, admin) });
  });

  app.post<{ Params: { slug: string; id: string } }>('/api/apps/:slug/requests/:id/force', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    if (!allowedApp(uid, req.params.slug, reply)) return reply;
    if (!isAdminEmail(config, getUser(db, uid)?.email)) {
      return reply.code(403).send({ error: 'Solo el administrador puede forzar solicitudes.' });
    }
    const id = Number(req.params.id);
    const target = Number.isInteger(id) ? getRequest(db, id) : null;
    if (!target || target.appSlug !== req.params.slug) {
      return reply.code(404).send({ error: 'Solicitud no encontrada.' });
    }
    const notes = String((req.body as { notes?: unknown } | undefined)?.notes ?? '').trim();
    if (!forceRequest(db, id, Date.now(), { skipReview: true, notes })) {
      return reply.code(400).send({ error: 'Esta solicitud no se puede forzar en su estado actual.' });
    }
    appendLog(db, id, notes ? `${FORCED_LOG_LINE} (${notes.slice(0, 140)})` : FORCED_LOG_LINE);
    wakeWorker?.();
    return { request: requestJson(db, getRequest(db, id)!, true) };
  });

  app.post<{ Params: { slug: string } }>('/api/apps/:slug/download-link', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    const a = allowedApp(uid, req.params.slug, reply);
    if (!a) return reply;
    if (!latestBuildFor(db, a, uid)) return reply.code(404).send({ error: 'Todavía no tienes una versión propia de esta app.' });
    const token = createDownloadToken(db, uid, req.params.slug);
    return { url: `${config.publicUrl}/apks/${req.params.slug}/latest.apk?dl=${token}` };
  });

  app.get<{ Querystring: { app?: string } }>('/api/push/config', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    const slug = String(req.query.app ?? '').trim();
    if (!slug || !allowedApp(uid, slug, reply)) return reply;
    const fcm = push?.clientConfig(slug) ?? null;
    return {
      configured: Boolean(push?.enabled && fcm),
      voiceConfigured: Boolean(config.voice.geminiApiKey),
      fcm,
    };
  });

  app.post('/api/devices/push-token', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    const body = (req.body ?? {}) as { app?: unknown; token?: unknown; platform?: unknown };
    const slug = typeof body.app === 'string' ? body.app.trim() : '';
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const platform = typeof body.platform === 'string' && body.platform.trim() ? body.platform.trim() : 'android';
    if (!slug || !allowedApp(uid, slug, reply)) return reply;
    if (!token || token.length > 512) return reply.code(400).send({ error: 'Token FCM inválido.' });
    upsertPushToken(db, uid, slug, token, platform);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/calls/:id/decline', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    const call = getVoiceCall(db, req.params.id);
    if (!call || call.userId !== uid) return reply.code(404).send({ error: 'Llamada no encontrada.' });
    finishVoiceCall(db, call.id, 'declined');
    return { ok: true };
  });

  app.get<{ Params: { slug: string } }>('/api/apps/:slug/calls', async (req, reply) => {
    const uid = apiUser(req, reply);
    if (uid === null) return reply;
    if (!allowedApp(uid, req.params.slug, reply)) return reply;
    return { calls: listVoiceCallsForUserApp(db, uid, req.params.slug, 10) };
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
    const session = getSession(db, token);
    if (!session?.userId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const targetApp = getApp(db, slug);
    if (!targetApp || !userCanUseApp(db, session.userId, slug)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const incomingCallId = parsedUrl.searchParams.get('callId')?.trim() || undefined;
    voiceWss.handleUpgrade(req, socket, head, (ws) => {
      void runVoiceCallSession(ws, {
        db,
        config,
        app: targetApp,
        userId: session.userId!,
        isAdmin: session.isAdmin,
        incomingCallId,
        submitRequest: submitUserRequest,
        wakeWorker,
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

  // --------------------------------------------------------- portal

  function portalUser(req: FastifyRequest): number | null {
    return getSession(db, cookies(req)[SESSION_COOKIE])?.userId ?? null;
  }

  interface Draft {
    slug: string;
    text: string;
    error: string;
  }

  interface PortalView {
    app?: string;
    sentTo?: string;
    ideas?: string;
    shown?: number;
    draft?: Draft;
  }

  const IDEA_FILTERS: { key: string; label: string; statuses?: RequestStatus[] }[] = [
    { key: 'all', label: 'All' },
    { key: 'built', label: 'Published', statuses: ['built'] },
    { key: 'open', label: 'In progress', statuses: ['pending', 'approved', 'running', 'review'] },
    { key: 'closed', label: 'Not published', statuses: ['failed', 'discarded', 'rejected'] },
  ];
  const IDEAS_PAGE = 5;

  function portalHref(slug: string, extra: Record<string, string | number> = {}): string {
    const q = new URLSearchParams({ app: slug, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v)])) });
    return `/apks?${q.toString()}`;
  }

  function renderPortal(req: FastifyRequest, uid: number, view: PortalView = {}) {
    const name = capitalizeFirst(getUser(db, uid)?.name ?? '');
    const apps = appsForUser(db, uid);
    const favorites = favoriteApps(db, uid);
    const current = apps.find((a) => a.slug === (view.draft?.slug ?? view.app)) ?? apps[0];
    const sentTo = view.sentTo ? apps.find((a) => a.slug === view.sentTo) : undefined;
    return page(
      'Your apps · Cerebro',
      html`
        <header class="topbar">
          <a class="brand" href="/apks">${BRAND_MARK}Cerebro</a>
          <div class="row">
            ${isAdmin(req) ? html`<a class="button secondary" href="/admin">${ICONS.shield}Admin</a>` : ''}
            <form method="post" action="/apks/logout"><button class="secondary">${ICONS.signOut}Sign out</button></form>
          </div>
        </header>
        <div class="portal-head">
          <p>Hi, ${name}</p>
          <h1>Your apps</h1>
        </div>
        ${apps.length > 1 ? appSwitcher(apps, favorites, current?.slug, '/apks') : ''}
        ${sentTo
          ? html`<p class="notice" role="status">Idea sent for ${sentTo.name}. The owner will review it; its status shows up in Your ideas.</p>`
          : ''}
        ${current
          ? portalAppCard(current, apps, favorites, uid, view)
          : html`<div class="card">Your account has no apps yet.</div>`}
        ${footer()}
        <script>if (matchMedia('(min-width: 860px)').matches) document.querySelectorAll('details.idea-toggle').forEach(function (d) { d.open = true; });</script>
      `,
      { bodyClass: 'portal' },
    );
  }

  function appSwitcher(apps: App[], favorites: Set<string>, currentSlug: string | undefined, base: string, counts?: Map<string, number>) {
    return html`<nav aria-label="Apps"><ul class="switcher">
      ${apps.map((a) => {
        const fav = favorites.has(a.slug);
        const info = appPage(a.slug);
        const n = counts?.get(a.slug) ?? 0;
        return html`<li class="${a.slug === currentSlug ? 'current' : ''}">
          <a href="${base}?app=${encodeURIComponent(a.slug)}" aria-current="${a.slug === currentSlug ? 'page' : 'false'}">
            <span class="app-icon">${info ? info.icon : ICONS.apps}</span>${a.name}${n ? html`<span class="count" aria-label="${n} pending">${n}</span>` : ''}
          </a>
          <form method="post" action="/apks/${a.slug}/favorite">
            <input type="hidden" name="favorite" value="${fav ? '0' : '1'}">
            <input type="hidden" name="back" value="${base}">
            <button class="fav ${fav ? 'on' : ''}" aria-label="${fav ? `Remove ${a.name} from favorites` : `Add ${a.name} to favorites`}"
              aria-pressed="${fav ? 'true' : 'false'}">${fav ? ICONS.heartFilled : ICONS.heart}</button>
          </form>
        </li>`;
      })}
    </ul></nav>`;
  }

  app.get<{ Querystring: { app?: string; sent?: string; enviada?: string; ideas?: string; shown?: string } }>('/apks', async (req, reply) => {
    reply.type('text/html; charset=utf-8');
    const uid = portalUser(req);
    if (uid === null) return reply.redirect('/', 303);
    const sent = req.query.sent ?? req.query.enviada;
    return renderPortal(req, uid, {
      app: req.query.app ?? sent,
      sentTo: sent,
      ideas: req.query.ideas,
      shown: Number(req.query.shown) || undefined,
    });
  });

  function buildSummary(b: Build): string {
    const r = getRequest(db, b.requestId);
    if (!r) return `Version ${b.versionCode}`;
    if (r.kind === 'revert') return `Undoes change ${r.revertSha?.slice(0, 7) ?? ''}`.trim();
    if (r.kind === 'sync') return 'Updated with the base app';
    if (r.userId === null) return 'Base version, built by hand';
    return r.text;
  }

  function versionPanel(a: App, b: Build, included: number) {
    return html`<div class="panel panel-version">
      <div class="row" style="justify-content:space-between; align-items:baseline">
        <h3>Your version ${b.versionCode}</h3>
        <span class="when">Published ${timeTag(b.createdAt, 'date')}</span>
      </div>
      <div class="whats-new">
        <p class="label">What's new</p>
        <p>${buildSummary(b)}</p>
      </div>
      <p class="muted">It has ${included} ${included === 1 ? 'idea of yours' : 'ideas of yours'} on top of the base version. It installs over
        the one you have, without losing your data.</p>
      <div class="actions">
        <a class="button" href="/apks/${a.slug}/latest.apk">${ICONS.download}Download version ${b.versionCode}</a>
        <details class="hint"><summary>How do I install it?</summary>
          <p>If Android asks, let your browser install apps just for this install.</p>
        </details>
      </div>
    </div>`;
  }

  function emptyPanel(a: App) {
    const base = latestBuildOn(db, a.slug, a.branch);
    return html`<div class="panel-empty">
      ${SEED_BRANCH}
      <div>
        <h3>You don't have your version yet</h3>
        <p>You'll get it when the owner approves and publishes your first idea. Meanwhile, use the base version of ${a.name}.</p>
        ${base && appPage(a.slug) ? html`<a class="button secondary" href="/apps/${a.slug}/apk">${ICONS.download}Download the base version</a>` : ''}
      </div>
    </div>`;
  }

  function ideaPanel(current: App, apps: App[], firstIdea: boolean, primary: boolean, draft?: Draft) {
    const fieldId = `idea-${current.slug}`;
    const form = html`<form class="panel panel-idea" method="post" action="/apks/requests">
      <h3>${firstIdea ? 'Your first idea' : 'New idea'}</h3>
      <p class="muted">One idea per request. If the owner approves it, it reaches your version.</p>
      ${apps.length > 1
        ? html`<label class="field" for="${fieldId}-app">App</label>
            <select id="${fieldId}-app" name="app" class="select">${apps.map(
              (a) => html`<option value="${a.slug}" ${a.slug === current.slug ? 'selected' : ''}>${a.name}</option>`,
            )}</select>`
        : html`<input type="hidden" name="app" value="${current.slug}">`}
      <label class="field" for="${fieldId}">What would you change?</label>
      <textarea id="${fieldId}" name="text" rows="6" minlength="${MIN_LENGTH}" maxlength="${MAX_LENGTH}" required
        aria-describedby="${fieldId}-help" placeholder="For example: add a dark mode"
        oninput="this.form.querySelector('.count').textContent = this.value.length + ' / ${MAX_LENGTH}'">${draft?.text ?? ''}</textarea>
      <div class="field-foot">
        <span id="${fieldId}-help" class="hint">Between ${MIN_LENGTH} and ${MAX_LENGTH} characters</span>
        <span class="count hint" aria-hidden="true">${(draft?.text ?? '').length} / ${MAX_LENGTH}</span>
      </div>
      <p class="public-note">${ICONS.globe}Your idea and the code it produces will be public on GitHub. Don't write personal data.</p>
      ${draft ? html`<p class="error" role="alert">${errorMessage(draft.error)}</p>` : ''}
      <button class="${primary ? '' : 'secondary'}">${ICONS.send}Send idea</button>
    </form>`;
    if (firstIdea || draft) return form;
    return html`<details class="idea-toggle"><summary>${ICONS.plus}New idea</summary>${form}</details>`;
  }

  function ideasSection(a: App, uid: number, view: PortalView, versionOf: (r: Request) => number | undefined) {
    const total = countRequests(db, { userId: uid, appSlug: a.slug });
    if (total === 0) return '';
    const filter = IDEA_FILTERS.find((f) => f.key === view.ideas) ?? IDEA_FILTERS[0];
    const shown = Math.min(Math.max(view.shown ?? IDEAS_PAGE, IDEAS_PAGE), 500);
    const where = { userId: uid, appSlug: a.slug, statuses: filter.statuses };
    const matching = countRequests(db, where);
    const reqs = listRequests(db, { ...where, limit: shown });
    return html`<section class="branch" aria-labelledby="ideas-${a.slug}">
      <h3 id="ideas-${a.slug}">Your ideas</h3>
      <nav class="filters" aria-label="Filter ideas">${IDEA_FILTERS.map(
        (f) => html`<a href="${portalHref(a.slug, { ideas: f.key })}#ideas-${a.slug}" aria-current="${f.key === filter.key ? 'true' : 'false'}">${f.label}</a>`,
      )}</nav>
      ${reqs.length
        ? html`<ol class="timeline">
            ${reqs.map((r) => ideaItem(r, versionOf(r)))}
            ${reqs.length === matching ? html`<li aria-hidden="true"><span class="node root"></span><p class="base">Built on the base version</p></li>` : ''}
          </ol>`
        : html`<p class="muted">No ideas here yet.</p>`}
      ${reqs.length < matching
        ? html`<div class="more-row"><span>Showing ${reqs.length} of ${matching}</span>
            <a class="button secondary" href="${portalHref(a.slug, { ideas: filter.key, shown: shown + 10 })}#ideas-${a.slug}">${ICONS.more}Show older ideas</a></div>`
        : ''}
    </section>`;
  }

  function ideaItem(r: Request, v: number | undefined) {
    const off = ['failed', 'discarded', 'rejected'].includes(r.status);
    const mine = r.status === 'built' && v !== undefined;
    const node = mine ? 'in' : r.status === 'built' ? 'trunk' : off ? 'off' : '';
    return html`<li>
      <span class="node ${node}" aria-hidden="true">${off ? ICONS.cross : ''}</span>
      <div style="flex:1; min-width:0">
        <div class="meta">
          ${mine
            ? html`<span class="pill-in">In your version ${v}</span>`
            : html`<span class="status ${r.status === 'built' ? 'trunk' : r.status}">${USER_STATUS_LABEL[r.status] ?? r.status}</span>`}
          <span class="when">${timeTag(r.createdAt, 'day')}</span>
        </div>
        <p class="idea ${off ? 'off-text' : ''}">${r.text}</p>
        ${aiNote(r.reason)}
      </div>
    </li>`;
  }

  function portalAppCard(a: App, apps: App[], favorites: Set<string>, uid: number, view: PortalView) {
    const b = latestBuildFor(db, a, uid);
    const branch = userBranch(uid);
    const versionOf = (r: Request) => (r.status === 'built' ? buildForRequest(db, r.id, branch)?.versionCode : undefined);
    const included = b
      ? listRequests(db, { userId: uid, appSlug: a.slug, statuses: ['built'], limit: 500 }).filter((r) => {
          const v = versionOf(r);
          return v !== undefined && v <= b.versionCode;
        }).length
      : 0;
    const hasIdeas = countRequests(db, { userId: uid, appSlug: a.slug }) > 0;
    const info = appPage(a.slug);
    const fav = favorites.has(a.slug);
    const draft = view.draft?.slug === a.slug ? view.draft : undefined;
    return html`
      <section class="app-block" aria-labelledby="app-${a.slug}">
        <div class="app-title">
          ${info ? html`<span class="app-icon">${info.icon}</span>` : ''}
          <h2 id="app-${a.slug}">${a.name}</h2>
          ${apps.length === 1
            ? html`<form method="post" action="/apks/${a.slug}/favorite">
                <input type="hidden" name="favorite" value="${fav ? '0' : '1'}"><input type="hidden" name="back" value="/apks">
                <button class="fav ${fav ? 'on' : ''}" aria-pressed="${fav ? 'true' : 'false'}"
                  aria-label="${fav ? `Remove ${a.name} from favorites` : `Add ${a.name} to favorites`}">${fav ? ICONS.heartFilled : ICONS.heart}</button>
              </form>`
            : ''}
          ${info ? html`<a class="more" href="/apps/${a.slug}">About the app</a>` : ''}
        </div>
        <div class="app-grid">
          ${b ? versionPanel(a, b, included) : emptyPanel(a)}
          ${ideaPanel(a, apps, !hasIdeas, !b, draft)}
          ${ideasSection(a, uid, view, versionOf)}
        </div>
      </section>`;
  }

  app.get<{ Querystring: { next?: string; app?: string } }>('/auth/google/start', async (req, reply) => {
    if (!google) return reply.code(503).send('Google sign-in is not configured.');
    const next = LOGIN_NEXT.includes(req.query.next ?? '') ? (req.query.next as string) : '/apks';
    const appSlug = req.query.app && getApp(db, req.query.app) ? req.query.app : null;
    const start = createOAuthState(db, next, appSlug);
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
    const res = startSession(identity, state.appSlug);
    if (!res.ok) return fail(res.status, res.status === 403 ? 'Your account is disabled.' : 'The admin account is not linked yet: run user:link on the server.');
    setCookie(reply, config, SESSION_COOKIE, res.token, config.sessionDays * 86400, '/');
    setCookie(reply, config, OAUTH_COOKIE, '', 0, OAUTH_COOKIE_PATH);
    return reply.redirect(state.next, 303);
  });

  app.post('/apks/logout', async (req, reply) => {
    deleteSession(db, cookies(req)[SESSION_COOKIE]);
    setCookie(reply, config, SESSION_COOKIE, '', 0, '/');
    return reply.redirect('/apks', 303);
  });

  async function submitIdea(req: FastifyRequest, reply: FastifyReply, slug: string) {
    const uid = portalUser(req);
    if (uid === null || !userCanUseApp(db, uid, slug)) return reply.redirect('/apks', 303);
    const text = String((req.body as { text?: unknown } | undefined)?.text ?? '');
    const res = await submitUserRequest(uid, slug, text);
    if (!res.ok) {
      reply.code(400).type('text/html; charset=utf-8');
      return renderPortal(req, uid, { draft: { slug, text, error: res.error } });
    }
    return reply.redirect(`/apks?app=${encodeURIComponent(slug)}&sent=${encodeURIComponent(slug)}`, 303);
  }

  app.post('/apks/requests', async (req, reply) =>
    submitIdea(req, reply, String((req.body as { app?: unknown } | undefined)?.app ?? '')),
  );

  app.post<{ Params: { slug: string } }>('/apks/:slug/requests', async (req, reply) => submitIdea(req, reply, req.params.slug));

  app.post<{ Params: { slug: string } }>('/apks/:slug/favorite', async (req, reply) => {
    const uid = portalUser(req);
    const body = (req.body ?? {}) as { favorite?: unknown; back?: unknown };
    const back = body.back === '/admin' ? '/admin' : '/apks';
    if (uid !== null && back === '/admin' && isAdmin(req) && getApp(db, req.params.slug)) grantApps(db, uid, [req.params.slug]);
    if (uid !== null) setFavorite(db, uid, req.params.slug, body.favorite === '1');
    return reply.redirect(`${back}?app=${encodeURIComponent(req.params.slug)}`, 303);
  });

  app.get<{ Params: { slug: string }; Querystring: { dl?: string } }>('/apks/:slug/latest.apk', async (req, reply) => {
    const slug = req.params.slug;
    let uid = portalUser(req);
    if (uid === null && req.query.dl) uid = useDownloadToken(db, req.query.dl, slug);
    const a = getApp(db, slug);
    if (uid === null || !a || !userCanUseApp(db, uid, slug)) return reply.code(404).send('Not found');
    const b = latestBuildFor(db, a, uid);
    if (!b) return reply.code(404).send("You don't have your own version of this app yet.");
    const file = path.join(config.apksDir, slug, b.apkFile);
    if (!fs.existsSync(file)) return reply.code(404).send('The APK file is not on the server.');
    reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="${slug}-v${b.versionCode}.apk"`)
      .header('cache-control', 'no-store');
    return reply.send(fs.createReadStream(file));
  });

  // ---------------------------------------------------------- admin

  /** Admin rights need the session flag and an email still listed in ADMIN_EMAILS. */
  function isAdmin(req: FastifyRequest): boolean {
    const s = getSession(db, cookies(req)[SESSION_COOKIE]);
    return !!s?.isAdmin && isAdminEmail(config, getUser(db, s.userId)?.email);
  }

  type AdminView = 'inbox' | 'builds' | 'settings';
  type AdminBox = 'needs' | 'building' | 'done';

  const ADMIN_VIEWS: { key: AdminView; label: string }[] = [
    { key: 'inbox', label: 'Inbox' },
    { key: 'builds', label: 'Builds' },
    { key: 'settings', label: 'Settings' },
  ];
  const BOXES: { key: AdminBox; label: string; statuses: RequestStatus[] }[] = [
    { key: 'needs', label: 'Needs you', statuses: ['pending', 'review'] },
    { key: 'building', label: 'Building', statuses: ['approved', 'running'] },
    { key: 'done', label: 'Done', statuses: ['built', 'failed', 'discarded', 'rejected'] },
  ];
  const HISTORY_FILTERS: { key: string; label: string; statuses: RequestStatus[] }[] = [
    { key: 'all', label: 'All', statuses: ['built', 'failed', 'discarded', 'rejected'] },
    { key: 'built', label: 'Built', statuses: ['built'] },
    { key: 'failed', label: 'Failed', statuses: ['failed'] },
    { key: 'discarded', label: 'Discarded', statuses: ['discarded'] },
    { key: 'rejected', label: 'Rejected', statuses: ['rejected'] },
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
    favorites: Set<string>;
    pendingBy: Map<string, number>;
    needsCount: number;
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

  function pickBox(query: { box?: string; hist?: string; shown?: string }, needs: number, building: number): AdminBox {
    const asked = BOXES.find((b) => b.key === query.box);
    if (asked) return asked.key;
    if (query.hist !== undefined || query.shown !== undefined) return 'done';
    return needs ? 'needs' : building ? 'building' : 'done';
  }

  function adminPage(title: string, shell: AdminShell, body: Raw, refreshSec?: number): string {
    return page(title, html`${adminBar(shell)}<main class="admin-main">${body}</main>`, { bodyClass: 'admin', bare: true, refreshSec });
  }

  app.get<{ Querystring: { app?: string; view?: string; box?: string; hist?: string; shown?: string; id?: string; saved?: string } }>(
    '/admin',
    async (req, reply) => {
      reply.type('text/html; charset=utf-8');
      if (!isAdmin(req)) {
        if (portalUser(req) !== null) {
          reply.code(403);
          return page('Admin · Cerebro', html`<div class="card">Your account is not an admin. <a href="/apks">Go to your apps</a></div>`);
        }
        return page('Admin · Cerebro', loginPage('Admin', '/admin', google !== undefined));
      }
      const favorites = favoriteApps(db, portalUser(req)!);
      const pendingBy = new Map<string, number>();
      for (const r of listRequests(db, { statuses: BOXES[0].statuses, limit: 500 })) {
        pendingBy.set(r.appSlug, (pendingBy.get(r.appSlug) ?? 0) + 1);
      }
      const apps = listApps(db).sort(
        (x, y) =>
          Number(favorites.has(y.slug)) - Number(favorites.has(x.slug)) ||
          (pendingBy.get(y.slug) ?? 0) - (pendingBy.get(x.slug) ?? 0) ||
          x.name.localeCompare(y.name),
      );
      const current = apps.find((a) => a.slug === req.query.app);
      const appSlug = current?.slug;
      const view = ADMIN_VIEWS.find((v) => v.key === req.query.view)?.key ?? 'inbox';
      const needs = countRequests(db, { appSlug, statuses: BOXES[0].statuses });
      const building = countRequests(db, { appSlug, statuses: BOXES[1].statuses });
      const settings = getBrainSettings(db, config);
      const usage = getUsageSummary(db, config);
      const shell: AdminShell = { view, appSlug, apps, favorites, pendingBy, needsCount: needs, settings, usage };

      if (view === 'builds') return adminPage('Builds · Admin · Cerebro', shell, adminBuildsView(current ? [current] : apps));
      if (view === 'settings') return adminPage('Settings · Admin · Cerebro', shell, adminSettingsView(settings, usage, apps, req.query.saved === '1'));

      const box = pickBox(req.query, needs, building);
      const histFilter = HISTORY_FILTERS.find((f) => f.key === req.query.hist) ?? HISTORY_FILTERS[0];
      const shown = Math.min(Math.max(Number(req.query.shown) || HISTORY_PAGE, HISTORY_PAGE), 500);
      const statuses = box === 'done' ? histFilter.statuses : BOXES.find((b) => b.key === box)!.statuses;
      const total = countRequests(db, { appSlug, statuses });
      const items = listRequests(db, { appSlug, statuses, limit: box === 'done' ? shown : 100 });
      const picked = Number(req.query.id) ? getRequest(db, Number(req.query.id)) : null;
      const selected = picked ?? items[0] ?? null;
      const link: AdminLink = {
        app: appSlug,
        box,
        hist: box === 'done' && histFilter.key !== 'all' ? histFilter.key : undefined,
        shown: box === 'done' && shown > HISTORY_PAGE ? shown : undefined,
      };
      const refresh = countRequests(db, { statuses: BOXES[1].statuses }) > 0 ? ADMIN_REFRESH_SEC : undefined;
      return adminPage(
        selected ? `#${selected.id} · Admin · Cerebro` : 'Admin · Cerebro',
        shell,
        html`<div class="inbox ${picked ? 'has-pick' : ''}">
          <section class="inbox-list" aria-label="Requests">
            <nav class="seg" aria-label="Filter requests">${BOXES.map(
              (b) => html`<a href="${adminHref({ app: appSlug, box: b.key })}" aria-current="${b.key === box ? 'true' : 'false'}">${b.label}${
                b.key === 'needs' && needs ? html`<span class="count">${needs}</span>` : ''
              }${b.key === 'building' && building ? html`<span class="count quiet">${building}</span>` : ''}</a>`,
            )}</nav>
            ${box === 'done'
              ? html`<nav class="filters" aria-label="Filter finished requests">${HISTORY_FILTERS.map(
                  (f) => html`<a href="${adminHref({ app: appSlug, box, hist: f.key === 'all' ? undefined : f.key })}" aria-current="${f.key === histFilter.key ? 'true' : 'false'}">${f.label}</a>`,
                )}</nav>`
              : ''}
            ${items.length
              ? html`<ul class="req-list">${items.map((r) => inboxRow(r, adminHref({ ...link, id: r.id }), r.id === selected?.id))}</ul>`
              : html`<p class="list-empty">${emptyBoxText(box, settings.autoApprove)}</p>`}
            ${box === 'done' && items.length < total
              ? html`<div class="more-row"><span>Showing ${items.length} of ${total}</span>
                  <a class="button secondary small" href="${adminHref({ ...link, shown: shown + HISTORY_PAGE })}">${ICONS.more}Show older</a></div>`
              : ''}
            ${box === 'needs' && items.length && settings.autoApprove
              ? html`<p class="list-hint">Auto-approve is on: only requests the safety gate stopped, and forced changes, wait here.</p>`
              : ''}
            ${box === 'building' && items.length
              ? html`<p class="list-hint">This page refreshes every ${ADMIN_REFRESH_SEC} s, except while you type.</p>`
              : ''}
            <a class="list-usage" href="${adminHref({ view: 'settings' })}">
              <span>${new Date().toLocaleString('en-US', { month: 'long' })} <strong>$${usage.monthCostUsd.toFixed(2)}</strong> of $${usage.monthlyBudgetUsd.toFixed(0)}</span>
              <span class="meter wide"><span style="width:${usage.monthlyBudgetUsd > 0 ? Math.min(100, Math.round((usage.monthCostUsd / usage.monthlyBudgetUsd) * 100)) : 0}%"></span></span>
              <span>${settings.agent === 'agy' ? settings.agyModel : settings.claudeModel} · ${settings.autoApprove ? 'auto-approve on' : 'manual approval'}</span>
            </a>
          </section>
          <article class="inbox-pane" aria-label="${selected ? `Request ${selected.id}` : 'No request selected'}">
            <a class="pane-back" href="${adminHref(link)}">${ICONS.arrowLeft}${BOXES.find((b) => b.key === box)!.label}</a>
            ${selected ? requestPane(selected) : html`<div class="pane-empty">${ICONS.check}<p>${emptyBoxText(box, settings.autoApprove)}</p></div>`}
          </article>
        </div>`,
        refresh,
      );
    },
  );

  function emptyBoxText(box: AdminBox, autoApprove: boolean): string {
    if (box === 'needs') {
      return autoApprove
        ? 'Nothing needs you. Auto-approve is on: requests that pass the safety gate go straight to the queue.'
        : 'Nothing needs you. New requests wait here for your approval.';
    }
    return box === 'building' ? 'Nothing is queued or building.' : 'Nothing here.';
  }

  function adminBar(s: AdminShell) {
    const spent = s.usage.monthCostUsd;
    const budget = s.usage.monthlyBudgetUsd;
    const pct = budget > 0 ? Math.min(100, Math.round((spent / budget) * 100)) : 0;
    const model = s.settings.agent === 'agy' ? s.settings.agyModel : s.settings.claudeModel;
    return html`<header class="admin-bar">
      <div class="admin-bar-row">
        <a class="brand" href="/apks">${BRAND_MARK}Cerebro <span class="brand-tag">Admin</span></a>
        <nav class="views" aria-label="Admin sections">${ADMIN_VIEWS.map(
          (v) => html`<a href="${adminHref({ view: v.key, app: s.appSlug })}" aria-current="${v.key === s.view ? 'page' : 'false'}">${v.label}${
            v.key === 'inbox' && s.needsCount ? html`<span class="count" aria-label="${s.needsCount} need you">${s.needsCount}</span>` : ''
          }</a>`,
        )}</nav>
        <p class="usage-line">
          <span class="usage-meta">${s.settings.agent} · ${model}</span>
          <span class="usage-meta">${s.settings.autoApprove ? 'auto-approve on' : 'manual approval'}</span>
          <a href="${adminHref({ view: 'settings' })}" class="usage-spend"><span class="meter" role="meter" aria-label="Monthly budget used" aria-valuemin="0" aria-valuemax="${budget}" aria-valuenow="${spent.toFixed(2)}"><span style="width:${pct}%"></span></span><strong>$${spent.toFixed(2)}</strong><span class="usage-of">of $${budget.toFixed(0)}</span></a>
        </p>
        <div class="bar-actions">
          <a class="button secondary small" href="/apks" aria-label="Your apps">${ICONS.apps}<span>Your apps</span></a>
          <form method="post" action="/apks/logout"><button class="secondary small" aria-label="Sign out">${ICONS.signOut}<span>Sign out</span></button></form>
        </div>
      </div>
      ${s.apps.length > 1 && s.view !== 'settings' ? html`<div class="admin-bar-row sub">${appFilter(s)}</div>` : ''}
    </header>`;
  }

  function appFilter(s: AdminShell) {
    return html`<nav class="app-filter" aria-label="Filter by app"><ul>
      <li><a href="${adminHref({ view: s.view })}" aria-current="${s.appSlug ? 'false' : 'page'}"><span class="app-icon">${ICONS.apps}</span>All apps</a></li>
      ${s.apps.map((a) => {
        const fav = s.favorites.has(a.slug);
        const waiting = s.pendingBy.get(a.slug) ?? 0;
        return html`<li>
          <a href="${adminHref({ view: s.view, app: a.slug })}" aria-current="${a.slug === s.appSlug ? 'page' : 'false'}">
            <span class="app-icon">${appPage(a.slug)?.icon ?? ICONS.apps}</span>${a.name}${waiting
              ? html`<span class="count" aria-label="${waiting} waiting">${waiting}</span>`
              : ''}
          </a>
          <form method="post" action="/apks/${a.slug}/favorite">
            <input type="hidden" name="favorite" value="${fav ? '0' : '1'}"><input type="hidden" name="back" value="/admin">
            <button class="fav ${fav ? 'on' : ''}" aria-pressed="${fav ? 'true' : 'false'}"
              aria-label="${fav ? `Remove ${a.name} from favorites` : `Add ${a.name} to favorites`}">${fav ? ICONS.heartFilled : ICONS.heart}</button>
          </form>
        </li>`;
      })}
    </ul></nav>`;
  }

  function requestTime(r: Request): number {
    return r.finishedAt ?? r.decidedAt ?? r.createdAt;
  }

  function inboxRow(r: Request, href: string, selected: boolean) {
    return html`<li><a class="req-row" href="${href}" aria-current="${selected ? 'true' : 'false'}">
      <span class="sn ${r.status}" aria-hidden="true"></span>
      <span class="req-head"><strong>#${r.id} · ${appName(r.appSlug)}</strong><span class="status ${r.status}">${STATUS_LABEL[r.status]}</span>${
        r.flags.length ? html`<span class="status flagged">Flagged</span>` : ''
      }</span>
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

  function authorIsAdmin(r: Request): boolean {
    return r.userId !== null && isAdminEmail(config, getUser(db, r.userId)?.email);
  }

  function diffStats(patch: string): string {
    const files = (patch.match(/^diff --git /gm) ?? []).length;
    const added = (patch.match(/^\+(?!\+\+)/gm) ?? []).length;
    const removed = (patch.match(/^-(?!--)/gm) ?? []).length;
    return `${files} ${files === 1 ? 'file' : 'files'}, +${added} −${removed}`;
  }

  function appName(slug: string): string {
    return getApp(db, slug)?.name ?? slug;
  }

  function requestFacts(r: Request) {
    const facts: [string, unknown][] = [['Branch', r.alsoMain ? `main, then ${r.branch}` : r.branch]];
    facts.push(['Requested', timeTag(r.createdAt, 'date')]);
    if (r.decidedAt) facts.push([r.status === 'rejected' ? 'Rejected' : 'Approved', timeTag(r.decidedAt, 'date')]);
    if (r.finishedAt) facts.push(['Finished', timeTag(r.finishedAt, 'date')]);
    const attempt = [...r.log.matchAll(/Intento (\d+)\/(\d+)/g)].at(-1);
    if (attempt) facts.push(['Attempt', `${attempt[1]} of ${attempt[2]}`]);
    const spent = requestUsage(db, r.id);
    if (spent.runs) facts.push(['Agent cost', `$${spent.costUsd.toFixed(2)} · ${spent.runs} ${spent.runs === 1 ? 'run' : 'runs'}`]);
    const build = r.status === 'built' ? buildForRequest(db, r.id) : null;
    if (build) facts.push(['Build', html`v${build.versionCode} · ${build.commitSha.slice(0, 7)} · <a href="/admin/builds/${build.id}/apk">Download APK</a>`]);
    return html`<dl class="req-facts">${facts.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}</dl>`;
  }

  function noteHeading(r: Request): string {
    if (r.status === 'rejected') return 'Why it was rejected';
    return r.kind === 'change' ? 'What the AI says' : 'Note';
  }

  function requestPane(r: Request) {
    const showLog = r.status === 'approved' || r.status === 'running' || r.status === 'failed';
    return html`<div class="pane-body">
        <div class="pane-head">
          <h1 class="pane-title">${r.text}</h1>
          <p class="pane-meta"><span class="status ${r.status}">${STATUS_LABEL[r.status]}</span>
            <span>#${r.id} · ${appName(r.appSlug)} · by ${r.userName ?? 'system'}${r.forced ? ' · forced' : ''}</span></p>
        </div>
        ${r.flags.length
          ? html`<ul class="flags" role="note">${r.flags.map((f) => html`<li>${ICONS.alert}${capitalizeFirst(flagLabel(f))}</li>`)}</ul>`
          : ''}
        ${requestFacts(r)}
        ${r.reason
          ? html`<section class="ai-note"><h2>${noteHeading(r)}</h2><p class="note-text">${richText(r.reason)}</p></section>`
          : ''}
        ${r.status === 'review' && r.reviewPatch
          ? html`<section class="pane-section"><h2>Code changes <span class="muted">${diffStats(r.reviewPatch)}</span></h2>
              <pre class="diff">${renderDiff(r.reviewPatch)}</pre></section>`
          : ''}
        ${r.log ? logBlock(r.log, showLog) : ''}
      </div>
      ${decisionBar(r)}`;
  }

  function decisionBar(r: Request) {
    const parts = [
      r.status === 'pending' ? pendingDecision(r) : '',
      r.status === 'review' ? reviewDecision(r) : '',
      isForceableRequest(r) ? forceDecision(r) : '',
      retryableCarry(r) ? retryDecision(r) : '',
      r.status === 'approved' || r.status === 'running'
        ? html`<p class="decision-wait">${r.status === 'running' ? 'Building now.' : 'Queued.'} This page refreshes every ${ADMIN_REFRESH_SEC} s, except while you type.</p>`
        : '',
    ].filter(Boolean);
    if (!parts.length) return '';
    return html`<div class="decision-bar ${r.flags.length && r.status === 'pending' ? 'risky' : ''}">${parts}</div>`;
  }

  function pendingDecision(r: Request) {
    const risky = r.flags.length > 0;
    const rejectForm = `reject-${r.id}`;
    return html`<div class="decision ${risky ? 'risky' : ''}">
        <form id="${rejectForm}" method="post" action="/admin/requests/${r.id}/reject"></form>
        <form id="approve-${r.id}" method="post" action="/admin/requests/${r.id}/approve"></form>
        <div class="decision-text">
          <strong>Approve #${r.id}?</strong>
          <span>${risky
            ? 'This idea has warnings. Read it carefully before approving it.'
            : `Claude builds it on ${r.branch}. Nothing reaches the app until the tests and the build pass.`}</span>
        </div>
        <div class="decision-actions">
          ${authorIsAdmin(r)
            ? html`<label class="also-main"><input type="checkbox" form="approve-${r.id}" name="alsoMain" value="on"> Also to main</label>`
            : ''}
          <button form="${rejectForm}" class="${risky ? 'danger' : 'quiet'}">${ICONS.x}Reject</button>
          <button form="approve-${r.id}" class="${risky ? 'secondary' : ''}">${ICONS.check}Approve</button>
        </div>
        <details class="reason">
          <summary>${ICONS.more}Add a reason to the rejection</summary>
          <div class="decision-field">
            <label for="reason-${r.id}">Reason, if you reject it</label>
            <input id="reason-${r.id}" form="${rejectForm}" type="text" name="reason" placeholder="Optional, e.g. not for this app">
          </div>
        </details>
      </div>`;
  }

  function reviewDecision(r: Request) {
    return html`<div class="decision">
      <div class="decision-text">
        <strong>Publish #${r.id}?</strong>
        <span>Builds the APK, then pushes to main and to ${r.branch}. You can undo it later with a revert.</span>
      </div>
      <div class="decision-actions">
        <form method="post" action="/admin/requests/${r.id}/discard"
          onsubmit="return confirm('Discard #${r.id}? The change will not reach the repo.')"><button class="quiet">${ICONS.x}Discard</button></form>
        <form method="post" action="/admin/requests/${r.id}/publish"><button>${ICONS.publish}Publish</button></form>
      </div>
    </div>`;
  }

  function forceDecision(r: Request) {
    return html`<details class="confirm force"><summary>
        <span class="decision-text"><strong>Force #${r.id}?</strong>
          <span>Builds it again with the core, dependencies and Android permissions unlocked. It goes to main, for everyone, and publishes directly once the tests pass.</span></span>
        <span class="button danger">${ICONS.bolt}Force #${r.id}…</span></summary>
      <p>This runs Claude again and publishes to main as soon as the sandbox tests pass, with no review step. A revert undoes it.</p>
      <form method="post" action="/admin/requests/${r.id}/force">
        <div class="decision-field" style="margin-bottom:10px">
          <label for="force-notes-${r.id}">Extra comments / clarifications (optional)</label>
          <textarea id="force-notes-${r.id}" name="notes" rows="3" maxlength="600" placeholder="Add context or clarify how to handle Cerebro’s feedback…"></textarea>
        </div>
        <button class="danger">${ICONS.bolt}Force #${r.id}</button>
      </form>
    </details>`;
  }

  function retryDecision(r: Request) {
    return html`<div class="decision">
      <div class="decision-text">
        <strong>Reached main but not ${r.branch}.</strong>
        <span>Applies the change already on main to ${r.branch} and builds its APK. Claude does not run again.</span>
      </div>
      <div class="decision-actions">
        <form method="post" action="/admin/requests/${r.id}/retry-branch"><button class="secondary">${ICONS.publish}Retry on ${r.branch}</button></form>
      </div>
    </div>`;
  }

  function retryableCarry(r: Request): boolean {
    const a = getApp(db, r.appSlug);
    return !!a && awaitsBranchCarry(r, a.branch);
  }

  function syncBar(a: App, branch: string) {
    return html`<div class="decision">
      <div class="decision-text">
        <strong>Sync ${branch} with ${a.branch}?</strong>
        <span>Brings ${a.branch}'s core, build files and dependencies to ${branch} and builds its APK. The branch keeps its own features.</span>
      </div>
      <div class="decision-actions">
        <form method="post" action="/admin/apps/${a.slug}/sync"><input type="hidden" name="branch" value="${branch}"><button class="secondary">${ICONS.arrowRight}Sync with ${a.branch}</button></form>
      </div>
    </div>`;
  }

  function adminBuildsView(apps: App[]) {
    return html`<div class="view">
      <div class="view-head">
        <h1>Builds</h1>
        <p>Each branch serves its newest APK: that is the one people download. A revert makes a new commit and a new APK; history is never rewritten.</p>
      </div>
      ${apps.map(appBuilds)}
    </div>`;
  }

  function branchHead(a: App, branch: string, current: Build) {
    return html`<header class="branch-head">
      <div><h3 class="${branch === a.branch ? '' : 'user'}">${branch}</h3><span>${branch === a.branch ? 'Base for everyone' : 'Own features'}</span></div>
      <a class="button" href="/admin/builds/${current.id}/apk">${ICONS.download}Download v${current.versionCode}</a>
    </header>`;
  }

  function appBuilds(a: App) {
    const byBranch = new Map<string, Build[]>();
    for (const b of listBuilds(db, a.slug, 40)) byBranch.set(b.branch, [...(byBranch.get(b.branch) ?? []), b]);
    const branches = [...byBranch.keys()].sort((x, y) => (x === a.branch ? -1 : y === a.branch ? 1 : x.localeCompare(y)));
    return html`<section class="build-app" aria-labelledby="builds-${a.slug}">
      <h2 id="builds-${a.slug}"><span class="app-icon">${appPage(a.slug)?.icon ?? ICONS.apps}</span>${a.name}</h2>
      ${branches.length
        ? html`<div class="branch-grid">${branches.map(
            (branch) => html`<section class="branch-card">
              ${branchHead(a, branch, byBranch.get(branch)![0])}
              ${isUserBranch(branch) ? syncBar(a, branch) : ''}
              <ol class="timeline ${branch === a.branch ? 'trunk-line' : ''}">${byBranch
                .get(branch)!
                .slice(0, 5)
                .map(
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
                        onsubmit="return confirm('Revert v${b.versionCode} on ${branch}? This makes a new commit and a new APK.')">
                        <button class="secondary small">${ICONS.undo}Revert v${b.versionCode}</button></form>
                    </div>
                  </li>`,
                )}</ol>
            </section>`,
          )}</div>`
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
    const claudeModels = ['claude-opus-5-5', 'claude-sonnet-5-5'];
    const agyModels = [
      'gemini-4-neon-high',
      'gemini-4-neon-medium',
      'gemini-4-carbon-high',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-high',
    ];
    const efforts: AgyConfig['effort'][] = ['low', 'medium', 'high', 'xhigh'];
    const geminiVoices = ['Charon', 'Kore', 'Puck', 'Fenrir', 'Aoede'];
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
        <p>Which agent builds the requests, how they get approved, what it may spend and how the Brain calls you.</p>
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
            <p>Writes the code for every approved request.</p>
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
              <input name="claudeModel" list="claude-models" value="${settings.claudeModel}">
              <datalist id="claude-models">${claudeModels.map((m) => html`<option value="${m}"></option>`)}</datalist>
            </label>
            <label>Max USD per run
              <input name="claudeMaxBudgetUsd" type="number" step="0.5" min="0.5" value="${settings.claudeMaxBudgetUsd}">
            </label>
          </div>
          <div class="form-grid agent-fields agy-only">
            <label>Model
              <input name="agyModel" list="agy-models" value="${settings.agyModel}">
              <datalist id="agy-models">${agyModels.map((m) => html`<option value="${m}"></option>`)}</datalist>
            </label>
            <label>Effort
              <select name="agyEffort">${efforts.map((e) => option(e, e, settings.agyEffort === e))}</select>
            </label>
          </div>
        </section>

        <section class="panel settings-group" aria-labelledby="approval-title">
          <div class="group-head">
            <h2 id="approval-title">Approval</h2>
            <p>Decides which requests wait for you in the inbox.</p>
          </div>
          <fieldset class="choices">
            <legend class="sr-only">Approval mode</legend>
            <label class="choice"><input type="radio" name="autoApprove" value="1" ${settings.autoApprove ? 'checked' : ''}>
              <span><strong>Auto-approve</strong><span>A local check and a safety classifier approve safe requests. The rest wait for you.</span></span></label>
            <label class="choice"><input type="radio" name="autoApprove" value="0" ${settings.autoApprove ? '' : 'checked'}>
              <span><strong>Manual</strong><span>Every request waits for your approval.</span></span></label>
          </fieldset>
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
            <label>When a build fails or waits for review
              <select name="ringOnReviewOrFail">
                ${option('1', 'Ring call (FCM)', settings.ringOnReviewOrFail)}
                ${option('0', 'Off', !settings.ringOnReviewOrFail)}
              </select>
            </label>
            <label>Gemini Live model
              <input name="geminiLiveModel" value="${settings.geminiLiveModel}">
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
            <p class="muted">Use a different agent, model or approval mode for one app. Empty fields inherit the settings above.</p>
            <div class="overrides">${apps.map((a) => {
              const ov = getAppSettingsOverride(db, a.slug);
              const eff = resolveAppSettings(db, config, a.slug);
              return html`<form method="post" action="/admin/apps/${encodeURIComponent(a.slug)}/config" class="ov-row">
                <div class="ov-app"><span class="app-icon">${appPage(a.slug)?.icon ?? ICONS.apps}</span><span><strong>${a.name}</strong><span class="ov-now">Now: ${eff.agent} · ${eff.agent === 'agy' ? eff.agyModel : eff.claudeModel} · ${eff.autoApprove ? 'auto-approve' : 'manual'}</span></span></div>
                <label>Agent
                  <select name="agent">
                    ${option('', `Inherit (${settings.agent})`, !ov.agent)}
                    ${option('claude', 'claude', ov.agent === 'claude')}
                    ${option('agy', 'agy', ov.agent === 'agy')}
                  </select>
                </label>
                <label>Model override
                  <input name="model" placeholder="${eff.agent === 'agy' ? eff.agyModel : eff.claudeModel}" value="${ov.model ?? ''}">
                </label>
                <label>Auto-approve
                  <select name="autoApprove">
                    ${option('', `Inherit (${settings.autoApprove ? 'ON' : 'OFF'})`, ov.autoApprove === undefined)}
                    ${option('1', 'ON', ov.autoApprove === true)}
                    ${option('0', 'OFF', ov.autoApprove === false)}
                  </select>
                </label>
                <button type="submit" class="secondary">Save ${a.name}</button>
              </form>`;
            })}</div>
          </section>`
        : ''}
    </div>`;
  }

  app.post('/admin/config', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const body = (req.body ?? {}) as Record<string, unknown>;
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
      claudeModel: typeof body.claudeModel === 'string' ? body.claudeModel : undefined,
      claudeMaxBudgetUsd: body.claudeMaxBudgetUsd !== undefined ? Number(body.claudeMaxBudgetUsd) : undefined,
      agyModel: typeof body.agyModel === 'string' ? body.agyModel : undefined,
      agyEffort,
      autoApprove: body.autoApprove === '1' ? true : body.autoApprove === '0' ? false : undefined,
      monthlyBudgetUsd: body.monthlyBudgetUsd !== undefined ? Number(body.monthlyBudgetUsd) : undefined,
      ringOnBuilt: body.ringOnBuilt === '1' ? true : body.ringOnBuilt === '0' ? false : undefined,
      ringOnReviewOrFail: body.ringOnReviewOrFail === '1' ? true : body.ringOnReviewOrFail === '0' ? false : undefined,
      geminiLiveModel: typeof body.geminiLiveModel === 'string' ? body.geminiLiveModel : undefined,
      geminiVoice: typeof body.geminiVoice === 'string' ? body.geminiVoice : undefined,
    });
    return reply.redirect('/admin?view=settings&saved=1#config', 303);
  });

  app.post<{ Params: { slug: string } }>('/admin/apps/:slug/config', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const agent = body.agent === 'agy' ? 'agy' : body.agent === 'claude' ? 'claude' : null;
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;
    const autoApprove = body.autoApprove === '1' ? true : body.autoApprove === '0' ? false : null;
    saveAppSettingsOverride(db, req.params.slug, { agent, model, autoApprove });
    return reply.redirect('/admin?view=settings&saved=1#config', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/approve', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const r = getRequest(db, Number(req.params.id));
    const alsoMain = (req.body as { alsoMain?: unknown } | undefined)?.alsoMain === 'on' && !!r && authorIsAdmin(r);
    if (r && decideRequest(db, r.id, { approve: true, alsoMain })) wakeWorker?.();
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/reject', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const reason = String((req.body as { reason?: unknown } | undefined)?.reason ?? '').trim();
    decideRequest(db, Number(req.params.id), { approve: false, reason: reason || null });
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/force', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const id = Number(req.params.id);
    const notes = String((req.body as { notes?: unknown } | undefined)?.notes ?? '').trim();
    if (forceRequest(db, id, Date.now(), { skipReview: true, notes })) {
      appendLog(db, id, notes ? `${FORCED_LOG_LINE} (${notes.slice(0, 140)})` : FORCED_LOG_LINE);
      wakeWorker?.();
    }
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/retry-branch', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const r = getRequest(db, Number(req.params.id));
    if (r && retryBranchCarry(db, r.id)) {
      appendLog(db, r.id, `${RETRY_LOG_PREFIX} ${r.branch} por el admin`);
      wakeWorker?.();
    }
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/publish', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    if (decideReview(db, Number(req.params.id), true)) wakeWorker?.();
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { id: string } }>('/admin/requests/:id/discard', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    decideReview(db, Number(req.params.id), false);
    return reply.redirect('/admin', 303);
  });

  app.post<{ Params: { slug: string } }>('/admin/apps/:slug/sync', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const branch = String((req.body as { branch?: unknown } | undefined)?.branch ?? '');
    if (queueBranchSync(db, req.params.slug, branch)) wakeWorker?.();
    return reply.redirect('/admin', 303);
  });

  app.get<{ Params: { id: string } }>('/admin/builds/:id/apk', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
    const b = getBuild(db, Number(req.params.id));
    const file = b ? path.join(config.apksDir, b.appSlug, b.apkFile) : '';
    if (!b || !fs.existsSync(file)) return reply.code(404).send('The APK file of this build is not on the server.');
    reply
      .type('application/vnd.android.package-archive')
      .header('content-disposition', `attachment; filename="${b.appSlug}-${b.branch.replaceAll('/', '-')}-v${b.versionCode}.apk"`)
      .header('cache-control', 'no-store');
    return reply.send(fs.createReadStream(file));
  });

  app.post<{ Params: { id: string } }>('/admin/builds/:id/revert', async (req, reply) => {
    if (!isAdmin(req)) return reply.code(403).send('Forbidden');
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
      <p class="muted">Only Google accounts authorized as admins can sign in.</p>
      ${enabled ? signInButton(next) : html`<p class="error">Google sign-in is not configured.</p>`}
    </div>`;
}
