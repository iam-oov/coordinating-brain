# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Owner (admin):** one person, the owner of every app. Uses `/admin` to approve or reject requests, read code changes, force failed requests, revert builds, sync user branches and tune the coding agent and budget. Uses it on the phone and on the desktop with equal weight; on the phone it is often opened right after an FCM ring call says a build is ready, failed or waits for review.
- **App users:** people who sign in with Google and ask for improvements to their own version of an app, from the app's mailbox or from the `/apks` portal. They never see `/admin`.

## Product Purpose

Cerebro lets the users of an app ask for improvements in plain words. A coding agent (Claude Code or Antigravity CLI) implements each approved request, the worker verifies it (diff gate, sandboxed tests, build) and publishes an APK on the author's own branch `users/<id>`. Every user gets their own version of the app. Success for the admin: no request waits longer than it must, nothing unsafe reaches a branch, and the monthly agent spend stays inside the budget.

## Positioning

One personal APK per user, built from their own words, on their own git branch, with a human owner who gates every change and can undo any build with a revert commit. History is never rewritten.

## Operating Context

- Request lifecycle: pending, approved (queued), running (building), review (forced request waiting for the owner to read the diff), built, failed, discarded, rejected.
- Auto-approve can replace manual approval behind a two-layer safety gate (local heuristic plus safety classifier); per-app overrides exist.
- The owner gets FCM ring calls or silent notifications when a build is ready, fails or waits for review, and can talk to the Brain by voice (Gemini Live).
- The admin page reloads every few seconds while something is queued or building, except while the owner types.
- Apps today: Jeep OBD2 and TalkBuddy. Branches: `main` plus `users/<id>` per user.

## Capabilities and Constraints

- Server-rendered HTML from Fastify (`src/server.ts`, `src/web/html.ts`), no client framework, plain forms with POST and redirect. Small inline scripts only (local time, copy log, auto-refresh).
- Admin actions: approve (optionally "also to main"), reject with a reason, publish or discard a reviewed diff, force a failed or discarded request, retry a branch carry, sync a user branch with main, revert a build, favorite an app, filter by app, filter and page history, save global config, save per-app overrides.
- Each request carries a step log (possibly several runs), an AI note, flags from moderation, and for review requests a unified diff.
- Usage: month spend, runs, remaining budget, all-time totals, split by agent and by app.
- UI copy is English today (`src/web/copy.ts` translates the Spanish log and moderation strings); the README still says the web UI is Spanish. Open decision, not changed by design work.

## Brand Commitments

- Name: Cerebro. Brand mark: the branch glyph in `BRAND_MARK`.
- The landing, portal and admin share one visual world: Bricolage Grotesque (self-hosted), green-tinted neutrals, blue for the user's branch, gold for a node that landed. The git-branch metaphor (trunk, branch, node) is the product's identity.

## Evidence on Hand

- Real request history, builds, logs and AI notes in production; app icons in `src/web/catalog.ts`; icons in `src/web/icons.ts`.
- No testimonials, metrics or third-party claims exist; none may be invented.

## Product Principles

1. The owner decides; nothing runs, publishes or reaches `main` without an explicit admin action or the declared auto-approve gate.
2. What needs a decision comes first; history and configuration wait below.
3. Every destructive or risky action states its consequence before it runs.
4. Logs and diffs are evidence: always reachable, never in the way.
5. Same truth on phone and desktop; neither is a reduced version of the other.

## Accessibility & Inclusion

Keyboard and screen-reader use of every action; touch targets of at least 44px on the phone; light and dark schemes follow the system; reduced motion respected.
