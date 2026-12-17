import { readFileSync } from 'node:fs';

import type { AppPage } from './catalog.ts';
import { APP_PAGES } from './catalog.ts';
import type { Raw } from './html.ts';
import { html, raw } from './html.ts';
import { ICONS } from './icons.ts';

const GITHUB_URL = 'https://github.com/iam-oov';
const APP_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export const BRAND_MARK = raw(`<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke-linecap="round">
  <path d="M7 3v18" stroke="currentColor" stroke-width="2.4"/>
  <path d="M7 8c0 4 10 2 10 7v6" stroke="var(--branch)" stroke-width="2.4"/>
  <circle cx="17" cy="16" r="2.6" fill="var(--node)"/>
</svg>`);

export const GOOGLE_G = raw(`<svg class="g-logo" viewBox="0 0 48 48" aria-hidden="true">
  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
</svg>`);

const PIPELINE_GRAPHIC = raw(`<svg class="branches" viewBox="0 0 420 330" role="img"
  aria-label="Each approved idea is built, verified in a sandbox, committed to main, and published as a new APK.">
  <g fill="none" stroke-linecap="round">
    <path class="trunk draw" d="M90 24V304" stroke-width="6"/>
  </g>
  <circle class="stem" cx="90" cy="56" r="8"/>
  <circle class="node" cx="90" cy="138" r="10"/>
  <circle class="node" cx="90" cy="216" r="10"/>
  <circle class="node" cx="90" cy="286" r="10"/>
  <g class="late">
    <text class="faint" x="116" y="61">main · base release</text>
    <text x="116" y="143">Dark mode</text>
    <text x="116" y="221">Voice quick prompt</text>
    <text x="116" y="291">Latest APK published</text>
  </g>
</svg>`);

export function signInButton(next: string, label = 'Sign in with Google'): Raw {
  return html`<a class="button" href="/auth/google/start?next=${encodeURIComponent(next)}">${GOOGLE_G}${label}</a>`;
}

export function topbar(signInEnabled: boolean, signedIn = false): Raw {
  return html`<header class="topbar">
    <a class="brand" href="${signedIn ? '/admin' : '/'}">${BRAND_MARK}Cerebro</a>
    ${signedIn
      ? html`<a class="button secondary" href="/admin">${ICONS.shield}Console</a>`
      : signInEnabled
        ? html`<a class="button secondary" href="/auth/google/start?next=%2Fadmin">${ICONS.login}Sign in</a>`
        : ''}
  </header>`;
}

export function footer(): Raw {
  return html`<footer class="footer">
    <span>v${APP_VERSION}</span>
    <span>Cerebro is a personal project by <a href="${GITHUB_URL}">Osvaldo Hinojosa</a> 🧡</span>
    <a href="/privacy">Privacy</a>
  </footer>`;
}

function appLink(a: AppPage): Raw {
  return html`<a class="app-link" href="/apps/${a.slug}">
    <span class="app-icon">${a.icon}</span>
    <span class="app-name">${a.name}</span>
    <span class="app-line">${a.line}</span>
  </a>`;
}

export function landingPage(signInEnabled: boolean): Raw {
  const cta = signInEnabled
    ? signInButton('/admin')
    : html`<p class="error">Google sign-in is not configured.</p>`;
  return html`
    ${topbar(signInEnabled)}

    <section class="hero">
      <div>
        <h1>Personal apps, improved on demand.</h1>
        <p class="lead">
          Cerebro turns ideas sent by voice or text into verified Android builds. An AI coding agent edits the repo,
          runs sandboxed tests and publishes the updated APK straight to main.
        </p>
        ${cta}
        <p class="muted note">Sign-in is restricted to authorized accounts. Public APKs below need no account.</p>
      </div>
      ${PIPELINE_GRAPHIC}
    </section>

    <section class="section">
      <h2>Cerebro's apps</h2>
      <div class="apps">${APP_PAGES.map(appLink)}</div>
      <p class="scope muted">
        Cerebro only manages this project's own apps and builds directly from their GitHub repositories.
      </p>
    </section>

    <section class="section">
      <h2>How it works</h2>
      <ol class="steps">
        <li><strong>Send an idea</strong>From the console, the Android app or a live voice call.</li>
        <li><strong>AI implements it</strong>A coding agent edits the codebase within safety guardrails.</li>
        <li><strong>Sandbox verifies it</strong>Automated analysis and tests run without network or secrets.</li>
        <li><strong>APK published</strong>Once tests and build pass, the commit lands on main and the APK is ready to download.</li>
      </ol>
    </section>

    <section class="section">
      <h2>What stays safe</h2>
      <div class="promises">
        <p><strong>Protected core by default</strong>Critical auth and mailbox files stay guarded unless explicitly forced.</p>
        <p><strong>Reversible history</strong>Commits land linearly on <a href="${GITHUB_URL}">GitHub</a> and any build can be reverted with one click.</p>
        <p><strong>Isolated test runs</strong>Tests run without internet and without access to keys or passwords.</p>
      </div>
    </section>

    ${footer()}
  `;
}

export function appDetailPage(a: AppPage, hasBuild: boolean, signInEnabled: boolean, signedIn: boolean): Raw {
  return html`
    ${topbar(signInEnabled, signedIn)}
    <article class="prose">
      <div class="row"><span class="app-icon">${a.icon}</span><h1>${a.name}</h1></div>
      <p class="lead">${a.summary}</p>
      ${hasBuild
        ? html`<p><a class="button" href="/apps/${a.slug}/apk" download>${ICONS.download}Download ${a.name} for Android</a></p>
            <p class="hint">Latest published Android build directly from main.</p>`
        : html`<p class="muted">There is no published APK of ${a.name} yet.</p>`}
      <details class="hint"><summary>How do I install an APK?</summary>
        <p>The app is not on the Play Store. When you open the downloaded file, Android will ask you to let your browser
          install apps. Allow it just for this install; you can turn it off again afterwards.</p>
      </details>
      <h2>What it does</h2>
      <ul class="facts">${a.features.map((f) => html`<li>${f}</li>`)}</ul>
      <h2>What you need</h2>
      <ul class="facts">${a.requirements.map((f) => html`<li>${f}</li>`)}</ul>
    </article>
    ${footer()}
  `;
}

export function privacyPage(signInEnabled: boolean, signedIn: boolean): Raw {
  return html`
    ${topbar(signInEnabled, signedIn)}
    <article class="prose">
      <h1>Privacy</h1>
      <p class="muted">Cerebro (cerebro.valdoh.com) and its apps. Last updated: December 16, 2026.</p>

      <h2>Access</h2>
      <p>Sign-in is restricted to whitelisted Google accounts only. We verify your Google email and name to open a
        session cookie or app bearer token. Public app pages and APK downloads require no account.</p>

      <h2>What we store</h2>
      <ul>
        <li>Session tokens for whitelisted accounts, plus push tokens and voice transcripts for active apps.</li>
        <li>Requests submitted through the console, app or voice calls, and the resulting build logs and APKs.</li>
      </ul>

      <h2>What is public</h2>
      <p>Code generated from implemented requests is committed to the app's repository on GitHub. Requests themselves
        should not include personal secrets or credentials.</p>

      <h2>In the apps</h2>
      <p>Jeep OBD2 keeps your vehicles and your API keys only on your phone, encrypted. The keys are only sent to
        Anthropic and YouTube when you search for repair videos.</p>

      <h2>Contact</h2>
      <p>The data lives on a private server. For questions or deletion requests, write to
        <a href="mailto:osvaldo.javier14@gmail.com">osvaldo.javier14@gmail.com</a>.</p>
    </article>
    ${footer()}
  `;
}
