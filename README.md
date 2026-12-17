# coordinating-brain

Personal backend (**Cerebro**) that receives improvement requests from whitelisted Google account(s), implements them with Claude Code or Antigravity CLI, verifies and builds the app in a sandbox, pushes linearly to `main`, and publishes the updated Android APK.

## How it works

```
 app / voice / console          worker                            GitHub + APKs
┌──────────────────────┐     ┌─────────────────────────────┐     ┌──────────────────────┐
│ whitelisted account  │     │ AI agent edits files        │     │ commit pushed to     │
│ signs in with Google │ ──▶ │ diff gate · sandbox · build │ ──▶ │ main · APK published │
│ and queues a request │     │ FIFO · retry & burn guards  │     │ + FCM ring / push    │
└──────────────────────┘     └─────────────────────────────┘     └──────────────────────┘
```

1. **Access.** Only Google accounts listed in `ALLOWED_EMAILS` (falling back to `ADMIN_EMAILS`) can sign in on the web console (`/admin`), mobile API, or voice WebSocket. Public pages (`/`, `/apps/:slug`, `/apps/:slug/apk`, `/privacy`, `/health`) stay open without login.
2. **Queueing.** Every request enters directly as `approved` and runs sequentially (FIFO) in the worker. Multiple requests can be queued per app (up to 2000 characters each).
3. **Implementation.** The worker clones `app.branch` (`main`) and runs either Claude Code (`claude -p --bare`, file tools only) or Antigravity CLI (`agy -p --sandbox`), recording cost, token counts, and duration in `usage_runs`.
4. **Diff gate.** Only the app's `allowedPaths` (`lib/`, `test/`, `assets/`), minus its **protected core** (`lib/core/`, `test/core/`); never `android/`, `ios/`, `.github/`, `.claude/`, `pubspec.*`, `CLAUDE.md`/`AGENTS.md`, secrets, or key files; at most 2000 changed lines; no binary files; no secrets or `Process.run`.
5. **Retry, Force & Cancel.**
   - **Retry** re-queues a failed or discarded request with standard diff-gate rules.
   - **Force** (from `/admin`, mobile API, or voice — optionally with extra notes) or submitting with `allowCore` unlocks `protectedPaths`, `pubspec.yaml`, and `AndroidManifest.xml`, while keeping Gradle, signing, CI, and secret blocks intact.
   - **Cancel / Abort** stops a queued or actively running build immediately (terminating the AI subprocess group and `cb-test@<id>.service` sandbox unit) and prevents any late push.
6. **Token-burn & crash guards.**
   - Configurable `MAX_ATTEMPTS` (default `2`, range `1..5`) and `AGY_TIMEOUT_MINUTES` (default `15`, range `1..60`) via `.env` and `/admin?view=settings`.
   - Repeated-error short-circuiting (`failureSignature`) stops retries early when consecutive attempts fail with the same error.
   - `SIGTERM`/`SIGINT` aborts active unpushed builds cleanly; on startup, only `running` requests with a recorded `pushed_sha` are re-queued to republish the APK (never re-running the AI), while unpushed crashed runs are marked `failed`.
7. **Verification, publish & rollback.** The worker runs `prepareCmd`, sandboxed `testCmd`, and `buildCmd`, bumps `versionCode`, commits, pushes to `main` (rebasing if `main` moved), and publishes the APK under `data/apks/<slug>/`. Any published build can be reverted in one click from `/admin` (`git revert` + new APK).
8. **Voice & push.** Bidirectional Gemini Live voice calls (`/api/apps/:slug/voice`) support live draft batching (`manage_draft`), explicit spoken confirmation before submitting (`submit_request`), status checks (`list_recent_requests`), request actions (`decide_request`: `retry` / `force` / `discard`), and a 5-second auto-close after playback finishes. Firebase FCM sends high-priority ring calls or notifications when a build finishes, fails, or is discarded.

## Endpoints

### Mobile API & Voice

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/login/google` | Google ID token (whitelisted) | Session token and registered apps |
| GET | `/api/apps` | bearer | Registered apps and latest `main` APK |
| GET | `/api/apps/:slug/requests` | bearer | Recent requests for an app |
| POST | `/api/apps/:slug/requests` | bearer | Queue a new request `{ "text": "…", "allowCore"?: boolean }` |
| POST | `/api/apps/:slug/requests/:id/force` | bearer | Force a failed/discarded request `{ "notes"?: "…" }` |
| POST | `/api/apps/:slug/requests/:id/cancel` | bearer | Cancel a queued request or abort a running build |
| POST | `/api/apps/:slug/download-link` | bearer | One-time URL (10 min) to download the latest APK |
| GET | `/api/push/config?app=:slug` | bearer | FCM client config and voice status |
| POST | `/api/devices/push-token` | bearer | Register FCM token for an app |
| POST | `/api/calls/:id/decline` | bearer | Decline an incoming voice call |
| GET | `/api/apps/:slug/calls` | bearer | Recent voice calls for an app |
| WSS | `/api/apps/:slug/voice` | bearer / `?token=` | Bidirectional Gemini Live voice call |

### Web Console & Public Pages

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/admin` | cookie | Unified console: composer, Inbox (`Building` / `Failed` / `Done`), `Builds`, `Settings` |
| POST | `/admin/requests` | cookie | Submit a new idea from the console |
| POST | `/admin/requests/:id/retry` | cookie | Retry a failed/discarded request without unlocking core |
| POST | `/admin/requests/:id/force` | cookie | Force a failed/discarded request (core unlocked, optional notes) |
| POST | `/admin/requests/:id/cancel` | cookie | Cancel a queued request or abort a running build |
| GET | `/admin/builds/:id/apk` | cookie | Download a specific historical build APK |
| POST | `/admin/builds/:id/revert` | cookie | Queue a `git revert` + rebuild for a published build |
| POST | `/admin/config` | cookie | Update global agent, models, budgets, retries, timeout, and voice settings |
| POST | `/admin/apps/:slug/config` | cookie | Override agent/model settings for a specific app |
| GET | `/apks/:slug/latest.apk` | cookie or `?dl=` | Latest APK for an app |
| GET | `/`, `/apps/:slug`, `/apps/:slug/apk`, `/privacy` | public | Landing, app info page, public APK download, privacy policy |
| GET | `/health` | — | Liveness check (`{"ok":true}`) |

## Configuration

Copy `.env.example` to `.env`. Key settings:

- **HTTP & Auth**: `PORT` (`8791`), `HOST`, `TRUST_PROXY`, `PUBLIC_URL`, `DATA_DIR` (`./data`), `GOOGLE_WEB_CLIENT_ID`, `GOOGLE_WEB_CLIENT_SECRET`, `ALLOWED_EMAILS` (comma-separated; falls back to `ADMIN_EMAILS`).
- **Worker & Sandbox**: `WORKER_ENABLED` (`1`), `WORKER_POLL_SECONDS` (`15`), `MAX_ATTEMPTS` (`2`, clamped `1..5`), `SANDBOX` (`systemd` or `none`), `SANDBOX_DIR` (`/var/lib/cb-sandbox`).
- **Coding Agents**: `AGENT_KIND` (`claude` or `agy`), `MONTHLY_BUDGET_USD`, `ANTHROPIC_API_KEY`, `CLAUDE_BIN`, `CLAUDE_MODEL`, `CLAUDE_MAX_BUDGET_USD`, `AGY_BIN`, `AGY_MODEL`, `AGY_EFFORT`, `AGY_TIMEOUT_MINUTES` (`15`, clamped `1..60`), `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`.
- **Voice & Push**: `GEMINI_API_KEY`, `GEMINI_LIVE_MODEL`, `GEMINI_VOICE`, `RING_ON_BUILT`, `RING_ON_FAIL`, `FCM_SERVICE_ACCOUNT_FILE`, `FCM_GOOGLE_SERVICES_FILE`.

## Run locally

Requires **Node.js 24+** (uses built-in `node:sqlite`, `node:test`, and native TypeScript type stripping — no build step).

```bash
npm install
npm run typecheck
npm test
cp .env.example .env            # set GOOGLE_* and ALLOWED_EMAILS; WORKER_ENABLED=0 to skip worker
npm run cli -- app:jeep         # register jeep-obd2
npm run cli -- app:talkbuddy    # register talkbuddy
node --env-file=.env src/main.ts
```

CLI commands: `app:jeep`, `app:talkbuddy`, `app:list`, `build:import <slug> <apk> <versionCode> <sha>`.

## Deployment

- Pushing to `main` runs `.github/workflows/ci.yml` (`typecheck` + `test`).
- After CI passes on `main`, `.github/workflows/deploy.yml` automatically deploys to `pi.valdoh.com` over Cloudflare Tunnel, restarts `coordinating-brain`, and verifies `/health`.
- Systemd and Polkit templates live in `deploy/` (`coordinating-brain.service`, `deploy/sandbox/cb-test@.service`, `deploy/sandbox/50-cb-test.rules`) and are installed manually on the server when updated.
