import path from 'node:path';

export type AgentKind = 'claude' | 'agy';

export const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5'] as const;
export const AGY_MODELS = ['gemini-4-neon-high', 'gemini-4-carbon-high'] as const;
export const GEMINI_LIVE_MODELS = ['gemini-3.8-live'] as const;
export const GEMINI_VOICES = ['Charon', 'Kore', 'Puck', 'Fenrir', 'Aoede'] as const;

export const DEFAULT_MAX_ATTEMPTS = 2;
export const MIN_MAX_ATTEMPTS = 1;
export const MAX_MAX_ATTEMPTS = 5;
export const DEFAULT_AGY_TIMEOUT_MINUTES = 15;
export const MIN_AGY_TIMEOUT_MINUTES = 1;
export const MAX_AGY_TIMEOUT_MINUTES = 60;

export interface ClaudeConfig {
  bin: string;
  model: string;
  bare: boolean;
  maxBudgetUsd: number;
}

export interface AgyConfig {
  bin: string;
  model: string;
  effort: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  timeoutMinutes: number;
}

export interface VoiceConfig {
  geminiApiKey: string;
  model: string;
  voice: string;
  ringOnBuilt: boolean;
  ringOnFail: boolean;
}

export interface FcmConfig {
  serviceAccountFile: string;
  googleServicesFile: string;
}

export interface GitHubConfig {
  token: string;
  issueLabel: string;
  webhookSecret: string;
}

export interface Config {
  port: number;
  host: string;
  trustProxy: boolean;
  publicUrl: string;
  dataDir: string;
  dbPath: string;
  apksDir: string;
  workDir: string;
  google: { webClientId: string; webClientSecret: string };
  allowedEmails: string[];
  sandbox: 'systemd' | 'none' | '';
  sandboxDir: string;
  sessionDays: number;
  workerEnabled: boolean;
  workerPollMs: number;
  maxAttempts: number;
  defaultAgent: AgentKind;
  monthlyBudgetUsd: number;
  claude: ClaudeConfig;
  agy: AgyConfig;
  voice: VoiceConfig;
  fcm: FcmConfig;
  github: GitHubConfig;
  gitAuthorName: string;
  gitAuthorEmail: string;
}

function emailList(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function sandboxMode(value: string | undefined): Config['sandbox'] {
  return value === 'systemd' || value === 'none' ? value : '';
}

export function isAllowedEmail(config: Config, email: string | null | undefined): boolean {
  return !!email && config.allowedEmails.includes(email.trim().toLowerCase());
}

function uniqueValues(base: readonly string[], configured: string): string[] {
  const clean = configured.trim();
  return clean && !base.includes(clean) ? [clean, ...base] : [...base];
}

export function allowedClaudeModels(config: Pick<Config, 'claude'>): string[] {
  return uniqueValues(CLAUDE_MODELS, config.claude.model);
}

export function allowedAgyModels(config: Pick<Config, 'agy'>): string[] {
  return uniqueValues(AGY_MODELS, config.agy.model);
}

export function allowedGeminiLiveModels(config: Pick<Config, 'voice'>): string[] {
  return uniqueValues(GEMINI_LIVE_MODELS, config.voice.model);
}

export function allowedGeminiVoices(config: Pick<Config, 'voice'>): string[] {
  return uniqueValues(GEMINI_VOICES, config.voice.voice);
}

function agentKind(value: string | undefined): AgentKind {
  return value === 'agy' ? 'agy' : 'claude';
}

function agyEffort(value: string | undefined): AgyConfig['effort'] {
  if (value === 'none' || value === 'low' || value === 'medium' || value === 'high' || value === 'xhigh' || value === 'max') {
    return value;
  }
  return 'high';
}

function clampInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dataDir = path.resolve(env.DATA_DIR ?? './data');
  return {
    port: Number(env.PORT ?? 8791),
    host: env.HOST ?? '127.0.0.1',
    trustProxy: env.TRUST_PROXY === '1',
    publicUrl: (env.PUBLIC_URL ?? 'http://127.0.0.1:8791').replace(/\/+$/, ''),
    dataDir,
    dbPath: path.join(dataDir, 'brain.db'),
    apksDir: path.join(dataDir, 'apks'),
    workDir: path.join(dataDir, 'work'),
    google: { webClientId: env.GOOGLE_WEB_CLIENT_ID ?? '', webClientSecret: env.GOOGLE_WEB_CLIENT_SECRET ?? '' },
    allowedEmails: emailList(env.ALLOWED_EMAILS || env.ADMIN_EMAILS),
    sandbox: sandboxMode(env.SANDBOX),
    sandboxDir: env.SANDBOX_DIR ?? '/var/lib/cb-sandbox',
    sessionDays: 30,
    workerEnabled: env.WORKER_ENABLED !== '0',
    workerPollMs: Number(env.WORKER_POLL_SECONDS ?? 15) * 1000,
    maxAttempts: clampInt(env.MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS, MIN_MAX_ATTEMPTS, MAX_MAX_ATTEMPTS),
    defaultAgent: agentKind(env.AGENT_KIND),
    monthlyBudgetUsd: Number(env.MONTHLY_BUDGET_USD ?? 50),
    claude: {
      bin: env.CLAUDE_BIN ?? 'claude',
      model: env.CLAUDE_MODEL ?? 'claude-opus-5-5',
      bare: env.CLAUDE_BARE !== '0',
      maxBudgetUsd: Number(env.CLAUDE_MAX_BUDGET_USD ?? 3),
    },
    agy: {
      bin: env.AGY_BIN ?? 'agy',
      model: env.AGY_MODEL ?? 'gemini-4-neon-high',
      effort: agyEffort(env.AGY_EFFORT),
      timeoutMinutes: clampInt(
        env.AGY_TIMEOUT_MINUTES,
        DEFAULT_AGY_TIMEOUT_MINUTES,
        MIN_AGY_TIMEOUT_MINUTES,
        MAX_AGY_TIMEOUT_MINUTES,
      ),
    },
    voice: {
      geminiApiKey: env.GEMINI_API_KEY ?? '',
      model: env.GEMINI_LIVE_MODEL ?? 'gemini-3.8-live',
      voice: env.GEMINI_VOICE ?? 'Charon',
      ringOnBuilt: env.RING_ON_BUILT !== '0',
      ringOnFail: env.RING_ON_FAIL !== '0',
    },
    fcm: {
      serviceAccountFile: env.FCM_SERVICE_ACCOUNT_FILE ?? '',
      googleServicesFile: env.FCM_GOOGLE_SERVICES_FILE ?? '',
    },
    github: {
      token: env.GITHUB_TOKEN ?? '',
      issueLabel: env.GITHUB_ISSUE_LABEL?.trim() || 'cerebro-idea',
      webhookSecret: env.GITHUB_WEBHOOK_SECRET ?? '',
    },
    gitAuthorName: env.GIT_AUTHOR_NAME ?? 'coordinating-brain[bot]',
    gitAuthorEmail: env.GIT_AUTHOR_EMAIL ?? 'coordinating-brain@users.noreply.github.com',
  };
}
