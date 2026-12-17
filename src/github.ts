import crypto from 'node:crypto';

import type { GitHubConfig } from './config.ts';

export interface GitHubRepoRef {
  owner: string;
  repo: string;
  fullName: string;
}

export interface CreatedGitHubIssue {
  number: number;
  url: string;
}

export interface CreateIssueInput {
  repoUrl: string;
  appName: string;
  text: string;
  authorName?: string | null;
  authorEmail?: string | null;
  allowCore?: boolean;
  label?: string;
}

export interface GitHubClient {
  readonly enabled: boolean;
  createIssue(input: CreateIssueInput): Promise<CreatedGitHubIssue>;
  markHandledByCerebro(repoUrl: string, issueNumber: number, comment: string, opts?: { close?: boolean }): Promise<void>;
}

const SSH_REPO_RE = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i;
const HTTPS_REPO_RE = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

export function parseGitHubRepo(repoUrl: string): GitHubRepoRef | null {
  const clean = repoUrl.trim();
  const match = SSH_REPO_RE.exec(clean) ?? HTTPS_REPO_RE.exec(clean);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2];
  return { owner, repo, fullName: `${owner}/${repo}` };
}

export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`, 'utf8');
  const received = Buffer.from(signatureHeader.trim(), 'utf8');
  if (expected.length !== received.length) return false;
  return crypto.timingSafeEqual(expected, received);
}

export function extractClosedIssueNumbers(commitMessage: string): number[] {
  const nums = new Set<number>();
  for (const match of commitMessage.matchAll(/(?:closes|close|closed|fixes|fix|fixed|resolves|resolve|resolved)\s+#(\d+)\b/gi)) {
    nums.add(Number(match[1]));
  }
  for (const match of commitMessage.matchAll(/\(#(\d+)\)/g)) {
    nums.add(Number(match[1]));
  }
  return [...nums].filter((n) => Number.isInteger(n) && n > 0);
}

export function buildIssueTitle(text: string): string {
  const firstLine = text.replace(/\s+/g, ' ').trim();
  const clipped = firstLine.length > 72 ? `${firstLine.slice(0, 71).trimEnd()}…` : firstLine;
  return `Idea: ${clipped}`;
}

export function buildIssueBody(input: CreateIssueInput): string {
  const author = input.authorName || input.authorEmail || 'Owner';
  const lines = [
    input.text.trim(),
    '',
    '---',
    `- **Origen:** Cerebro (\`coordinating-brain\`)`,
    `- **App:** ${input.appName}`,
    `- **Autor:** ${author}`,
  ];
  if (input.allowCore) {
    lines.push('- **Nota:** El owner marcó que esta idea podría requerir cambios en el núcleo protegido o dependencias.');
  }
  return lines.join('\n');
}

export function createGitHubClient(
  config: GitHubConfig,
  fetchImpl: typeof fetch = fetch,
): GitHubClient {
  const token = config.token.trim();
  const defaultLabel = config.issueLabel.trim() || 'cerebro-idea';

  async function api(method: string, endpoint: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetchImpl(`https://api.github.com${endpoint}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'coordinating-brain',
        'x-github-api-version': '2022-11-28',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`GitHub API ${method} ${endpoint} devolvió ${res.status}: ${text.slice(0, 240)}`);
    }
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  return {
    enabled: Boolean(token),
    async createIssue(input: CreateIssueInput): Promise<CreatedGitHubIssue> {
      if (!token) throw new Error('GITHUB_TOKEN no está configurado.');
      const ref = parseGitHubRepo(input.repoUrl);
      if (!ref) throw new Error(`No se pudo resolver el repositorio de GitHub desde ${input.repoUrl}.`);
      const label = input.label?.trim() || defaultLabel;
      const created = await api('POST', `/repos/${ref.owner}/${ref.repo}/issues`, {
        title: buildIssueTitle(input.text),
        body: buildIssueBody(input),
        labels: label ? [label] : [],
      });
      const num = Number(created.number);
      const url = typeof created.html_url === 'string' ? created.html_url : `https://github.com/${ref.fullName}/issues/${num}`;
      if (!Number.isInteger(num) || num <= 0) {
        throw new Error('GitHub no devolvió un número de issue válido.');
      }
      return { number: num, url };
    },
    async markHandledByCerebro(
      repoUrl: string,
      issueNumber: number,
      comment: string,
      opts?: { close?: boolean },
    ): Promise<void> {
      if (!token) return;
      const ref = parseGitHubRepo(repoUrl);
      if (!ref) return;
      await api('POST', `/repos/${ref.owner}/${ref.repo}/issues/${issueNumber}/labels`, {
        labels: ['handled-by-cerebro'],
      });
      if (comment.trim()) {
        await api('POST', `/repos/${ref.owner}/${ref.repo}/issues/${issueNumber}/comments`, {
          body: comment.trim(),
        });
      }
      if (opts?.close) {
        await api('PATCH', `/repos/${ref.owner}/${ref.repo}/issues/${issueNumber}`, {
          state: 'closed',
        });
      }
    },
  };
}
