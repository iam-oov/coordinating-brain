# AGENTS.md — `coordinating-brain`

Instructions and engineering invariants for AI agents working in this repository.

## Project Overview

`coordinating-brain` (**Cerebro**) is a single-process Node.js backend that turns improvement ideas from whitelisted Google account(s) into verified Android APKs for personal apps (currently `jeep-obd2` and `talkbuddy`).

Core subsystems:
- **HTTP & Admin Console (`src/server.ts`, `src/web/`)**: Fastify REST API for Android clients, SSR unified console at `/admin` (Inbox with `Building` / `Failed` / `Done`, `Builds`, `Settings`), public app pages at `/apps/:slug` and `/apps/:slug/apk`, and WebSocket upgrade for voice at `/api/apps/:slug/voice`.
- **Auth (`src/google.ts`, `src/auth.ts`, `src/config.ts`)**: Single-whitelist Google OAuth (`ALLOWED_EMAILS`, fallback `ADMIN_EMAILS`). Mobile uses Google ID tokens (RS256) → Bearer session tokens; web uses OAuth 2.0 + PKCE → HTTP-only cookies. No multi-user roles or per-user branches.
- **Voice (`src/voice/callSession.ts`, `src/voice/geminiLive.ts`)**: Bidirectional PCM 16k WebSocket bridge to Gemini Live API with server-side tool calling (`manage_draft`, `submit_request`, `list_recent_requests`, `decide_request`, `end_call`).
- **Worker & Pipeline (`src/worker/`)**: Claims `approved` requests FIFO from SQLite, clones `app.branch` (`main`), runs the configured coding agent (`ClaudeCliRunner` or `AgyCliRunner` via `DynamicAgentRunner`), validates changes with `diffGate`, runs tests in a `systemd` sandbox (`cb-test@%i`), bumps `versionCode`, commits/pushes linearly to `main`, and publishes APKs under `data/apks/<slug>/`.
- **Push (`src/push/fcm.ts`)**: Firebase FCM HTTP v1 notifications (`incoming_call` / `build_ready`) when a build succeeds, fails, or is discarded.
- **Persistence (`src/db.ts`, `src/store.ts`)**: Built-in `node:sqlite` (`DatabaseSync`) in WAL mode (`data/brain.db`).

## Runtime & TypeScript Rules

- **Node.js 24+** (CI runs Node 26) executing `.ts` files directly via native type stripping — **there is no build step**.
- `tsconfig.json` enables `strict`, `noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`:
  - Always include `.ts` extensions in relative imports (`import { foo } from './foo.ts'`).
  - Always use `import type` for type-only imports.
  - Never use non-erasable TypeScript syntax (`enum`, `namespace`, parameter properties like `constructor(public x: number)`).
- Keep dependencies minimal (`fastify`, `jose`, `ws` only; prefer Node built-ins like `node:sqlite`, `node:test`, `node:crypto`).
- Keep production source files self-explanatory without inline comments; tests may include brief comments describing scenarios or regressions.

## Repository Map

| Path | Responsibility |
|---|---|
| `src/main.ts` | Bootstraps DB, apps, crash recovery, sandbox, worker, Fastify server, and `SIGTERM`/`SIGINT` shutdown |
| `src/config.ts` | Env parsing, defaults, clamp ranges, and closed model/voice allowlists |
| `src/apps.ts` | Built-in app definitions (`JEEP_OBD2`, `TALK_BUDDY`) |
| `src/db.ts` | SQLite WAL initialization, schema v1, automatic legacy DB archiving |
| `src/store.ts` | Queries/mutations for apps, sessions, requests, builds, settings, usage runs, push tokens, voice calls |
| `src/server.ts` | All HTTP/SSR/API routes, `/admin` UI & actions, WebSocket voice upgrade |
| `src/cli.ts` | Maintenance CLI (`app:jeep`, `app:talkbuddy`, `app:list`, `build:import`) |
| `src/worker/worker.ts` | FIFO polling loop, `AbortController` handle, graceful shutdown |
| `src/worker/pipeline.ts` | Clone, retry loop, `failureSignature` short-circuit, diff gate, sandbox verify, rebase/push, APK publish, revert |
| `src/worker/diffGate.ts` | Path allowlist, `protectedPaths`, `ALWAYS_FORBIDDEN`, `FORBIDDEN_LINES`, line cap, Force extra files |
| `src/worker/dynamicRunner.ts` | Dispatches to `runner.ts` (Claude Code) or `agyRunner.ts` (Antigravity CLI) and logs `usage_runs` |
| `src/worker/exec.ts` | Process execution with POSIX process-group termination on `AbortSignal` / timeout |
| `src/worker/sandbox.ts` | `SystemdSandbox` (`systemctl start`/`stop cb-test@<id>.service`) and `DirectSandbox` (`SANDBOX=none`) |
| `src/voice/callSession.ts` | Voice call lifecycle, draft batching, confirmation guard, PCM drain + 5s auto-hangup |
| `deploy/` | Systemd unit (`coordinating-brain.service`), sandbox unit (`cb-test@.service`), Polkit rule (`50-cb-test.rules`) |
| `test/` | Serial `node:test` integration/unit suite with fakes in `test/helpers.ts` |

## Commands & Verification

Always run both checks before finishing or committing:

```bash
npm run typecheck
npm test
```

Local run and CLI:

```bash
node --env-file=.env src/main.ts
npm run cli -- app:list
```

## Critical Invariants & Gotchas

1. **Diff gate security (`src/worker/diffGate.ts`)**:
   - Standard runs may only touch `app.allowedPaths` minus `app.protectedPaths` and never touch `ALWAYS_FORBIDDEN` (`android/`, `ios/`, `.github/`, `.claude/`, `pubspec.*`, `CLAUDE.md`, `AGENTS.md`, secrets, keystores, binaries, >2000 lines, or `FORBIDDEN_LINES`).
   - Forcing (`forced=1` / `allowCore`) unlocks `protectedPaths` plus `pubspec.yaml` and `android/app/src/main/AndroidManifest.xml`, while keeping Gradle, signing, CI, and secret checks strictly enforced.
2. **Token-burn & cancellation guards**:
   - `MAX_ATTEMPTS` defaults to `2` (`1..5`); `AGY_TIMEOUT_MINUTES` defaults to `15` (`1..60`). Both are configurable via env and `/admin?view=settings`.
   - `failureSignature()` in `src/worker/pipeline.ts` short-circuits retries when two consecutive attempts fail with the same normalized error.
   - Any new async/subprocess work in runners, pipeline, or sandbox MUST honor `AbortSignal` so cancel (`POST /admin/requests/:id/cancel`, `POST /api/apps/:slug/requests/:id/cancel`, voice discard) and `SIGTERM` stop immediately without pushing or burning tokens.
   - `recoverStuckRequests()` on startup only re-queues `running` requests that already have `pushed_sha IS NOT NULL` (to republish the APK without re-running the AI); unpushed `running` requests are marked `failed`.
   - Never call the AI again if `req.pushedSha` is already set.
3. **Closed model allowlists (`src/config.ts`)**:
   - Settings selects in `/admin?view=settings` only allow models/voices from `CLAUDE_MODELS`, `AGY_MODELS`, `GEMINI_LIVE_MODELS`, `GEMINI_VOICES` (plus any explicitly configured env value). Update `src/config.ts` when adding or retiring models.
4. **Voice confirmation & playback drain (`src/voice/callSession.ts`)**:
   - Ideas collected during a call are batched via `manage_draft` and submitted as a single request via `submit_request` only after explicit spoken confirmation (`user_confirmed: true`).
   - Post-submission 5-second auto-hangup must wait for output PCM playback drain so agent speech is never cut off.
5. **Testing isolation**:
   - Tests run serially (`--test-concurrency=1`) using temporary SQLite DBs and fake runners/sandboxes. Never invoke real GitHub remotes, live AI CLIs, Gemini Live, or FCM in tests.

## CI & Deployment

- `.github/workflows/ci.yml` runs `npm ci`, `npm run typecheck`, and `npm test` on PRs and pushes to `main`.
- `.github/workflows/deploy.yml` triggers automatically after a successful `CI` run on `main`, SSHing into `pi.valdoh.com` via Cloudflare Tunnel to `git reset --hard`, run `npm ci --omit=dev`, restart `coordinating-brain`, and verify `GET /health`.
- **Manual server step for `deploy/` changes**: `deploy.yml` does **not** install `/etc/systemd/system/*` or `/etc/polkit-1/rules.d/*`. If you edit files under `deploy/`, note clearly that they must also be copied onto `pi.valdoh.com` and reloaded (`systemctl daemon-reload`).

## Keeping Docs in Sync

- Update `README.md` and `AGENTS.md` when adding/changing endpoints, environment variables, model lists, worker guards, or deployment units.
- Update `PRODUCT.md` if product scope, user roles, or managed apps change.
