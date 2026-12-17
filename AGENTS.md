# AGENTS.md — `coordinating-brain`

Instructions and engineering invariants for AI agents working in this repository.

## Project Overview

`coordinating-brain` (**Cerebro**) is a single-process Node.js backend that captures improvement ideas from whitelisted Google account(s), routes them by default to GitHub Issues for Orca's universal `Idea Judge` / `Feature Builder` bots, builds and publishes Android APKs on `main` pushes via GitHub webhooks, and provides an on-demand local coding worker (`Claude Code` / `Antigravity CLI`) as direct fallback.

Core subsystems:
- **HTTP, Webhooks & Admin Console (`src/server.ts`, `src/web/`)**: Fastify REST API for Android clients, `POST /webhooks/github` (HMAC-SHA256 verified `push` handler), SSR console at `/admin` (Inbox with `Building` / `Issues` / `Failed` / `Done`, `Builds`, `Settings`), public app pages (`/apps/:slug`, `/apps/:slug/apk`), and WebSocket upgrade for voice at `/api/apps/:slug/voice`.
- **GitHub Integration (`src/github.ts`)**: Native `fetch` REST client (`createIssue`, `markHandledByCerebro`), repo URL parser, HMAC-SHA256 webhook verifier, and commit issue-reference extractor.
- **Auth (`src/google.ts`, `src/auth.ts`, `src/config.ts`)**: Single-whitelist Google OAuth (`ALLOWED_EMAILS`, fallback `ADMIN_EMAILS`). Mobile uses Google ID tokens (RS256) → Bearer session tokens; web uses OAuth 2.0 + PKCE → HTTP-only cookies.
- **Voice (`src/voice/callSession.ts`, `src/voice/geminiLive.ts`)**: Bidirectional PCM 16k WebSocket bridge to Gemini Live API with server-side tool calling (`manage_draft`, `submit_request`, `list_recent_requests`, `decide_request`, `end_call`).
- **Worker & Pipeline (`src/worker/`)**: Claims `approved` requests FIFO from SQLite:
  - `kind='sync_build'` (webhook-triggered external `main` commits): checks out SHA, runs `prepareCmd` + `buildCmd --build-number=<nextVersionCode>` (no `testCmd`, no AI, no push-back), publishes APK, closes matching `issue` requests, and notifies via FCM.
  - `kind='change' | 'revert'`: runs coding agent (`ClaudeCliRunner` or `AgyCliRunner` via `DynamicAgentRunner`), validates via `diffGate`, runs `systemd` sandbox tests (`cb-test@%i`), pushes to `main`, publishes APK, closes linked GitHub Issue if any, and notifies via FCM.
- **Push (`src/push/fcm.ts`)**: Firebase FCM HTTP v1 notifications (`incoming_call` / `build_ready`).
- **Persistence (`src/db.ts`, `src/store.ts`)**: Built-in `node:sqlite` (`DatabaseSync`) in WAL mode (`data/brain.db`).

## Runtime & TypeScript Rules

- **Node.js 24+** (CI runs Node 26) executing `.ts` files directly via native type stripping — **no build step**.
- `tsconfig.json` enforces `strict`, `noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`:
  - Always include `.ts` extensions in relative imports.
  - Always use `import type` for type-only imports.
  - Never use non-erasable TypeScript syntax (`enum`, `namespace`, parameter properties).
- Keep dependencies minimal (`fastify`, `jose`, `ws` only; prefer Node built-ins).
- Keep production source files free of inline comments; tests may include brief comments describing scenarios or regressions.

## Repository Map

| Path | Responsibility |
|---|---|
| `src/main.ts` | Bootstraps DB, apps, crash recovery, GitHub client, sandbox, worker, Fastify server, and `SIGTERM`/`SIGINT` shutdown |
| `src/config.ts` | Env parsing, defaults, clamp ranges, GitHub config, and closed model/voice allowlists |
| `src/github.ts` | GitHub REST client (`createIssue`, `markHandledByCerebro`), repo URL parser, HMAC-SHA256 verifier, commit issue parser |
| `src/apps.ts` | Built-in app definitions (`JEEP_OBD2`, `TALK_BUDDY`) |
| `src/db.ts` | SQLite WAL initialization, schema v1, in-place additive column migration (`ensureRequestColumns`), legacy DB archiving |
| `src/store.ts` | Queries/mutations for apps, sessions, requests (`issue`/`approved`/`running`/`built`/`failed`/`discarded`), builds, settings, usage, push tokens, voice calls |
| `src/server.ts` | Universal request helpers (`submitOwnerRequest`, `runOwnerRequestLocally`, `cancelOwnerRequest`), `POST /webhooks/github`, API/SSR routes, WebSocket voice upgrade |
| `src/cli.ts` | Maintenance CLI (`app:jeep`, `app:talkbuddy`, `app:list`, `build:import`) |
| `src/worker/worker.ts` | FIFO polling loop, `AbortController` handle, graceful shutdown |
| `src/worker/pipeline.ts` | Clone, `syncBuildFromMain` (no `testCmd`, `--build-number`), retry loop, `failureSignature`, diff gate, sandbox verify, rebase/push, APK publish, revert |
| `src/worker/diffGate.ts` | Path allowlist, `protectedPaths`, `ALWAYS_FORBIDDEN`, `FORBIDDEN_LINES`, line cap, Force extra files |
| `src/worker/dynamicRunner.ts` | Dispatches to `runner.ts` (Claude Code) or `agyRunner.ts` (Antigravity CLI) and logs `usage_runs` |
| `src/worker/exec.ts` | Subprocess execution with POSIX process-group termination on `AbortSignal` / timeout |
| `src/worker/sandbox.ts` | `SystemdSandbox` (`systemctl start`/`stop cb-test@<id>.service`) and `DirectSandbox` (`SANDBOX=none`) |
| `src/voice/callSession.ts` | Voice call lifecycle, draft batching, confirmation guard, `run_directly` / `run_local`, PCM drain + 5s auto-hangup |
| `deploy/` | Systemd unit (`coordinating-brain.service`), sandbox unit (`cb-test@.service`), Polkit rule (`50-cb-test.rules`) |
| `test/` | Serial `node:test` suite with fakes in `test/helpers.ts` |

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

1. **Universal request routing (DRY)**:
   - `/admin`, mobile API, and voice MUST all go through `submitOwnerRequest`, `runOwnerRequestLocally`, and `cancelOwnerRequest` in `src/server.ts` so validation, GitHub Issue sync (`handled-by-cerebro`), and worker wake/abort stay consistent.
2. **Webhook-first `sync_build` (no polling, no `testCmd`)**:
   - `POST /webhooks/github` runs inside an encapsulated Fastify plugin with raw `Buffer` JSON parsing so HMAC-SHA256 verification uses exact wire bytes without affecting other routes.
   - `sync_build` NEVER invokes the AI runner, NEVER runs `testCmd` (PR CI already ran tests), NEVER commits back to `main`, and bumps Android `versionCode` via `--build-number=<nextVersionCode>`.
3. **Diff gate security (`src/worker/diffGate.ts`)**:
   - Standard local AI runs may only touch `app.allowedPaths` minus `app.protectedPaths` and never touch `ALWAYS_FORBIDDEN` (`android/`, `ios/`, `.github/`, `.claude/`, `pubspec.*`, `CLAUDE.md`, `AGENTS.md`, secrets, keystores, binaries, >2000 lines, or `FORBIDDEN_LINES`).
   - Forcing (`forced=1` / `allowCore`) unlocks `protectedPaths` plus `pubspec.yaml` and `android/app/src/main/AndroidManifest.xml`, while keeping Gradle, signing, CI, and secret checks enforced.
4. **Token-burn & cancellation guards**:
   - `MAX_ATTEMPTS` defaults to `2` (`1..5`); `AGY_TIMEOUT_MINUTES` defaults to `15` (`1..60`).
   - `failureSignature()` short-circuits consecutive identical verification failures.
   - All subprocess/sandbox/runner work must honor `AbortSignal`.
   - `recoverStuckRequests()` only re-queues `running` requests with `pushed_sha IS NOT NULL`; unpushed crashed runs are marked `failed`.
5. **Closed model allowlists (`src/config.ts`)**:
   - Update `CLAUDE_MODELS`, `AGY_MODELS`, `GEMINI_LIVE_MODELS`, `GEMINI_VOICES` in `src/config.ts` when adding or retiring models.
6. **Testing isolation**:
   - Tests run serially (`--test-concurrency=1`) using temp SQLite DBs and fake runners/sandboxes/GitHub clients. Never hit real GitHub, live AI CLIs, Gemini Live, or FCM in tests.

## CI & Deployment

- `.github/workflows/ci.yml` runs `npm ci`, `npm run typecheck`, and `npm test` on PRs and pushes to `main`.
- `.github/workflows/deploy.yml` triggers automatically after green CI on `main`, deploying to `pi.valdoh.com` over Cloudflare Tunnel and verifying `GET /health`.
- **Manual server step for `deploy/` changes**: `deploy.yml` does **not** install `/etc/systemd/system/*` or `/etc/polkit-1/rules.d/*`; copy those manually on `pi.valdoh.com` and run `systemctl daemon-reload`.

## Keeping Docs in Sync

- Update `README.md`, `AGENTS.md`, and `PRODUCT.md` when adding/changing endpoints, env vars, model lists, worker guards, or deployment units.
