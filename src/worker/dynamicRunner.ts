import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import { getBrainSettings, recordUsageRun, resolveAppSettings } from '../store.ts';
import { AgyCliRunner } from './agyRunner.ts';
import type { AgentRunner, ImplementInput, ImplementOutput } from './runner.ts';
import { ClaudeCliRunner } from './runner.ts';

export class DynamicAgentRunner implements AgentRunner {
  readonly db: Db;
  readonly config: Config;
  readonly apiKey: string;
  readonly secretPaths: string[];

  constructor(db: Db, config: Config, apiKey: string, secretPaths: string[]) {
    this.db = db;
    this.config = config;
    this.apiKey = apiKey;
    this.secretPaths = secretPaths;
  }

  async implement(input: ImplementInput): Promise<ImplementOutput> {
    const effective = resolveAppSettings(this.db, this.config, input.app.slug);
    const startedAt = Date.now();

    if (effective.agent === 'agy') {
      const runner = new AgyCliRunner({
        bin: this.config.agy.bin,
        model: effective.agyModel,
        effort: effective.agyEffort,
        timeoutMinutes: effective.agyTimeoutMinutes,
      });
      const out = await runner.implement(input);
      recordUsageRun(this.db, {
        requestId: input.request.id,
        appSlug: input.app.slug,
        agent: 'agy',
        model: effective.agyModel,
        costUsd: out.costUsd ?? null,
        inputTokens: out.inputTokens ?? null,
        outputTokens: out.outputTokens ?? null,
        durationMs: Date.now() - startedAt,
      });
      return out;
    }

    const runner = new ClaudeCliRunner(
      {
        bin: this.config.claude.bin,
        model: effective.claudeModel,
        bare: this.config.claude.bare,
        maxBudgetUsd: effective.claudeMaxBudgetUsd,
      },
      this.apiKey,
      this.secretPaths,
    );
    const out = await runner.implement(input);
    recordUsageRun(this.db, {
      requestId: input.request.id,
      appSlug: input.app.slug,
      agent: 'claude',
      model: effective.claudeModel,
      costUsd: out.costUsd ?? null,
      durationMs: Date.now() - startedAt,
    });
    return out;
  }

  async toSpanish(text: string, cwd: string, signal?: AbortSignal): Promise<string> {
    const settings = getBrainSettings(this.db, this.config);
    if (settings.agent === 'agy') {
      const runner = new AgyCliRunner({
        bin: this.config.agy.bin,
        model: settings.agyModel,
        effort: 'low',
        timeoutMinutes: settings.agyTimeoutMinutes,
      });
      return runner.toSpanish(text, cwd, signal);
    }
    const runner = new ClaudeCliRunner(
      {
        bin: this.config.claude.bin,
        model: settings.claudeModel,
        bare: this.config.claude.bare,
        maxBudgetUsd: settings.claudeMaxBudgetUsd,
      },
      this.apiKey,
      this.secretPaths,
    );
    return runner.toSpanish(text, cwd, signal);
  }
}
