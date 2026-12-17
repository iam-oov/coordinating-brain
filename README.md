# coordinating-brain

Personal 24/7 backend (**Cerebro**) for your Android apps (`Jeep OBD2` and `TalkBuddy`):
- **Issue-first intake (Orca universal agents):** by default, new ideas from `/admin`, the Android app, or Gemini Live voice calls open a GitHub Issue (`cerebro-idea`) in the target repo so Orca's universal `Idea Judge` and `Feature Builder` bots can debate, `/grill-me`, and open a PR.
- **Webhook-driven APK publishing:** when a PR merges to `main`, `POST /webhooks/github` triggers an instant `sync_build` (skips `testCmd` and AI, bumps Android `versionCode` via `--build-number` without committing back to `main`), publishes the APK, closes matching Cerebro issue requests, and sends an FCM notification/ring.
- **Direct Cerebro fallback:** whenever Orca is off or you want a fast change right now, submit with `mode: "direct"` (or click **Run in Cerebro** on any open Issue) to run Claude Code or Antigravity CLI locally with `diffGate` + `systemd` sandbox.

## How it works

```
 app / voice / console          GitHub + Orca (default)           Cerebro APK publish
┌──────────────────────┐     ┌──────────────────────────────┐     ┌──────────────────────┐
│ whitelisted account  │ ──▶ │ GitHub Issue (cerebro-idea)  │ ──▶ │ merge PR to main     │
│ signs in with Google │     │ Idea Judge → Feature Builder │     │ POST /webhooks/github│
└──────────┬───────────┘     └──────────────────────────────┘     │ sync_build → APK+FCM │
           │                                                      └──────────────────────┘
           └─ (manual "Run directly in Cerebro" / fallback) ──▶ Claude/Agy + diffGate + sandbox
```

1. **Access.** Only Google accounts listed in `ALLOWED_EMAILS` (falling back to `ADMIN_EMAILS`) can sign in on `/admin`, the mobile API, or voice WebSocket. Public pages (`/`, `/apps/:slug`, `/apps/:slug/apk`, `/privacy`, `/health`) stay open without login.
2. **Intake routing.** When `GITHUB_TOKEN` is set, new ideas default to creating a GitHub Issue (`status: issue`, label `GITHUB_ISSUE_LABEL`, default `cerebro-idea`). Passing `mode: "direct"` (API), checking **Run directly in Cerebro** (`/admin`), or asking in voice (`run_directly: true`) queues straight into Cerebro's worker (`status: approved`). You can also promote any `issue` request later via **Run in Cerebro** (`run-local`), which tags the GitHub Issue `handled-by-cerebro`.
3. **Webhook APK publishing (`sync_build`).** `POST /webhooks/github` verifies `X-Hub-Signature-256` with `GITHUB_WEBHOOK_SECRET`. On a `push` to `refs/heads/<branch>` for a registered app whose SHA is not yet built, it enqueues a `sync_build`: checks out the commit, runs `prepareCmd` + `buildCmd --build-number=<nextVersionCode>` (no `testCmd`, no AI, no push back), publishes the APK, closes any Cerebro `issue` request referenced by `Closes #<N>` / `(#<N>)`, and rings/notifies via FCM.
4. **Local AI worker & diff gate.** Direct/fallback runs clone `main`, run Claude Code (`claude -p --bare`) or Antigravity CLI (`agy -p --sandbox`), enforce `diffGate` (`allowedPaths` minus `protectedPaths`; never `android/`, `ios/`, `.github/`, `.claude/`, `pubspec.*`, `CLAUDE.md`/`AGENTS.md`, secrets, keys, binaries, >2000 lines, or `Process.run`), run `systemd` sandbox tests, bump `versionCode`, push to `main`, and close the linked GitHub Issue if it originated as one.
5. **Retry, Force & Cancel.**
   - **Retry** re-queues a failed/discarded request with standard rules.
   - **Force** unlocks `protectedPaths`, `pubspec.yaml`, and `AndroidManifest.xml` (optionally with extra notes).
   - **Cancel / Abort** stops queued or running builds immediately (killing the subprocess group and `cb-test@<id>.service`), or discards an `issue` request and closes it on GitHub.
6. **Token-burn & crash guards.** Configurable `MAX_ATTEMPTS` (default `2`, `1..5`) and `AGY_TIMEOUT_MINUTES` (default `15`, `1..60`), repeated-error short-circuiting (`failureSignature`), immediate `SIGTERM` abort, and safe startup recovery (only re-queues `pushed_sha IS NOT NULL`).
7. **Voice & push.** Bidirectional Gemini Live calls (`/api/apps/:slug/voice`) batch ideas with `manage_draft`, confirm aloud before `submit_request` (supports `run_directly`), list statuses (`list_recent_requests`), act on requests (`decide_request`: `retry` / `force` / `discard` / `run_local`), and auto-hangup 5s after playback drains.

## Endpoints

### Mobile API & Voice

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/login/google` | Google ID token (whitelisted) | Session token and registered apps |
| GET | `/api/apps` | bearer | Registered apps and latest `main` APK |
| GET | `/api/apps/:slug/requests` | bearer | Recent requests for an app |
| POST | `/api/apps/:slug/requests` | bearer | Submit a request `{ "text": "…", "allowCore"?: boolean, "mode"?: "issue" \| "direct" }` |
| POST | `/api/apps/:slug/requests/:id/run-local` | bearer | Promote a GitHub Issue request to run directly in Cerebro |
| POST | `/api/apps/:slug/requests/:id/force` | bearer | Force a failed/discarded request `{ "notes"?: "…" }` |
| POST | `/api/apps/:slug/requests/:id/cancel` | bearer | Cancel/discard an issue, queued request, or running build |
| POST | `/api/apps/:slug/download-link` | bearer | One-time URL (10 min) to download the latest APK |
| GET | `/api/push/config?app=:slug` | bearer | FCM client config and voice status |
| POST | `/api/devices/push-token` | bearer | Register FCM token for an app |
| POST | `/api/calls/:id/decline` | bearer | Decline an incoming voice call |
| GET | `/api/apps/:slug/calls` | bearer | Recent voice calls for an app |
| WSS | `/api/apps/:slug/voice` | bearer / `?token=` | Bidirectional Gemini Live voice call |

### Web Console, Webhooks & Public Pages

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/webhooks/github` | HMAC-SHA256 (`GITHUB_WEBHOOK_SECRET`) | GitHub `push` webhook that enqueues `sync_build` APK builds |
| GET | `/admin` | cookie | Unified console: composer, Inbox (`Building` / `Issues` / `Failed` / `Done`), `Builds`, `Settings` |
| POST | `/admin/requests` | cookie | Submit a new idea (Issue by default, or direct via `runDirect=on`) |
| POST | `/admin/requests/:id/run-local` | cookie | Promote an `issue` request into Cerebro's local worker |
| POST | `/admin/requests/:id/retry` | cookie | Retry a failed/discarded request without unlocking core |
| POST | `/admin/requests/:id/force` | cookie | Force a failed/discarded request (core unlocked, optional notes) |
| POST | `/admin/requests/:id/cancel` | cookie | Cancel/abort a queued or running build, or discard+close an Issue |
| GET | `/admin/builds/:id/apk` | cookie | Download a specific historical build APK |
| POST | `/admin/builds/:id/revert` | cookie | Queue a `git revert` + rebuild for a published build |
| POST | `/admin/config` | cookie | Update global agent, models, budgets, retries, timeout, and voice settings |
| POST | `/admin/apps/:slug/config` | cookie | Override agent/model settings for a specific app |
| GET | `/apks/:slug/latest.apk` | cookie or `?dl=` | Latest APK for an app |
| GET | `/`, `/apps/:slug`, `/apps/:slug/apk`, `/privacy` | public | Landing, app info page, public APK download, privacy policy |
| GET | `/health` | — | Liveness check (`{"ok":true}`) |

## Configuration

Copy `.env.example` to `.env`:

- **HTTP & Auth**: `PORT` (`8791`), `HOST`, `TRUST_PROXY`, `PUBLIC_URL`, `DATA_DIR` (`./data`), `GOOGLE_WEB_CLIENT_ID`, `GOOGLE_WEB_CLIENT_SECRET`, `ALLOWED_EMAILS` (falls back to `ADMIN_EMAILS`).
- **GitHub Issues & Webhook**: `GITHUB_TOKEN` (fine-grained PAT with `Issues: Read & Write`), `GITHUB_ISSUE_LABEL` (`cerebro-idea`), `GITHUB_WEBHOOK_SECRET` (HMAC-SHA256 secret for `POST /webhooks/github`).
- **Worker & Sandbox**: `WORKER_ENABLED` (`1`), `WORKER_POLL_SECONDS` (`15`), `MAX_ATTEMPTS` (`2`, `1..5`), `SANDBOX` (`systemd` or `none`), `SANDBOX_DIR` (`/var/lib/cb-sandbox`).
- **Coding Agents**: `AGENT_KIND` (`claude` or `agy`), `MONTHLY_BUDGET_USD`, `ANTHROPIC_API_KEY`, `CLAUDE_BIN`, `CLAUDE_MODEL`, `CLAUDE_MAX_BUDGET_USD`, `AGY_BIN`, `AGY_MODEL`, `AGY_EFFORT`, `AGY_TIMEOUT_MINUTES` (`15`, `1..60`), `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`.
- **Voice & Push**: `GEMINI_API_KEY`, `GEMINI_LIVE_MODEL`, `GEMINI_VOICE`, `RING_ON_BUILT`, `RING_ON_FAIL`, `FCM_SERVICE_ACCOUNT_FILE`, `FCM_GOOGLE_SERVICES_FILE`.

## Run locally

Requires **Node.js 24+** (uses built-in `node:sqlite`, `node:test`, and native TypeScript type stripping — no build step).

```bash
npm install
npm run typecheck
npm test
cp .env.example .env            # set GOOGLE_*, ALLOWED_EMAILS, GITHUB_*; WORKER_ENABLED=0 to skip worker
npm run cli -- app:jeep         # register jeep-obd2
npm run cli -- app:talkbuddy    # register talkbuddy
node --env-file=.env src/main.ts
```

CLI commands: `app:jeep`, `app:talkbuddy`, `app:list`, `build:import <slug> <apk> <versionCode> <sha>`.

## Deployment

- Pushing to `main` runs `.github/workflows/ci.yml` (`typecheck` + `test`).
- After CI passes on `main`, `.github/workflows/deploy.yml` automatically deploys to `pi.valdoh.com` over Cloudflare Tunnel, restarts `coordinating-brain`, and verifies `/health`.
- Systemd and Polkit templates live in `deploy/` (`coordinating-brain.service`, `deploy/sandbox/cb-test@.service`, `deploy/sandbox/50-cb-test.rules`) and are installed manually on the server when updated.
