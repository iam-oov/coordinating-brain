import path from 'node:path';

export type AgentKind = 'claude' | 'agy';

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
}

export interface VoiceConfig {
  geminiApiKey: string;
  model: string;
  voice: string;
  ringOnBuilt: boolean;
  ringOnReviewOrFail: boolean;
}

export interface FcmConfig {
  serviceAccountFile: string;
  googleServicesFile: string;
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
  adminEmails: string[];
  sandbox: 'systemd' | 'none' | '';
  sandboxDir: string;
  sessionDays: number;
  workerEnabled: boolean;
  workerPollMs: number;
  defaultAgent: AgentKind;
  autoApprove: boolean;
  monthlyBudgetUsd: number;
  classifierModel: string;
  claude: ClaudeConfig;
  agy: AgyConfig;
  voice: VoiceConfig;
  fcm: FcmConfig;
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

export function isAdminEmail(config: Config, email: string | null | undefined): boolean {
  return !!email && config.adminEmails.includes(email.toLowerCase());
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
    adminEmails: emailList(env.ADMIN_EMAILS),
    sandbox: sandboxMode(env.SANDBOX),
    sandboxDir: env.SANDBOX_DIR ?? '/var/lib/cb-sandbox',
    sessionDays: 30,
    workerEnabled: env.WORKER_ENABLED !== '0',
    workerPollMs: Number(env.WORKER_POLL_SECONDS ?? 15) * 1000,
    defaultAgent: agentKind(env.AGENT_KIND),
    autoApprove: env.AUTO_APPROVE !== '0',
    monthlyBudgetUsd: Number(env.MONTHLY_BUDGET_USD ?? 50),
    classifierModel: env.CLASSIFIER_MODEL ?? 'claude-sonnet-5-5',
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
    },
    voice: {
      geminiApiKey: env.GEMINI_API_KEY ?? '',
      model: env.GEMINI_LIVE_MODEL ?? 'gemini-3.8-live',
      voice: env.GEMINI_VOICE ?? 'Charon',
      ringOnBuilt: env.RING_ON_BUILT !== '0',
      ringOnReviewOrFail: env.RING_ON_REVIEW_OR_FAIL !== '0',
    },
    fcm: {
      serviceAccountFile: env.FCM_SERVICE_ACCOUNT_FILE ?? '',
      googleServicesFile: env.FCM_GOOGLE_SERVICES_FILE ?? '',
    },
    gitAuthorName: env.GIT_AUTHOR_NAME ?? 'coordinating-brain[bot]',
    gitAuthorEmail: env.GIT_AUTHOR_EMAIL ?? 'coordinating-brain@users.noreply.github.com',
  };
}
