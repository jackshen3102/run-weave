import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import type Database from "better-sqlite3";
import { resolveRepoRoot } from "../../core/manifest.ts";
import { ExperienceProactiveInjector } from "../../../backend/src/experience/proactive-injector";
import { ExperienceService } from "../../../backend/src/experience/service";
import type {
  EvalCase,
  EvalSuiteModule,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import {
  prepareExperienceStoreClone,
  resolveProdExperienceDbPath,
} from "./db-clone.ts";
import { executeLiveABCase } from "./live-ab-runner.ts";
import { executeReplayCase } from "./replay-runner.ts";

const require = createRequire(import.meta.url);

export const suiteModule: EvalSuiteModule = {
  suite: "experience-memory",

  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    if (evalCase.executionKind === "snapshot_replay") {
      const trials = await executeReplayCase(evalCase, trialIndex, totalTrials, ctx);
      return { trials };
    }
    const trials = await executeLiveABCase(evalCase, trialIndex, totalTrials, ctx);
    return { trials };
  },

  async sampleProductionLogs(opts: {
    sinceDays: number;
    limit: number;
  }): Promise<Array<Record<string, unknown>>> {
    const repoRoot = resolveRepoRoot();
    const { prodDbPath } = await resolveProdExperienceDbPath(repoRoot);
    if (!existsSync(prodDbPath)) return [];

    const Driver = require(
      process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR ?? "better-sqlite3",
    ) as typeof Database;
    const db = new Driver(prodDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: 5000,
      nativeBinding: process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING,
    });
    try {
      const cutoffIso = new Date(
        Date.now() - Math.max(1, opts.sinceDays) * 86_400_000,
      ).toISOString();
      const rows = db
        .prepare("SELECT bucket, id, value FROM documents WHERE bucket IN ('records', 'feedback', 'lookups')")
        .all() as Array<{ bucket: string; id: string; value: string }>;

      const samples: Array<Record<string, unknown>> = [];
      for (const row of rows) {
        if (samples.length >= opts.limit) break;
        try {
          const parsed = JSON.parse(row.value) as Record<string, unknown>;
          const ts = String(parsed.recordedAt ?? parsed.updatedAt ?? parsed.at ?? "");
          if (ts && ts < cutoffIso) continue;
          if (
            row.bucket === "feedback" ||
            parsed.state === "needs_revalidation" ||
            (row.bucket === "lookups" && Array.isArray(parsed.excluded) && parsed.excluded.length > 0)
          ) {
            samples.push({
              bucket: row.bucket,
              id: row.id,
              state: parsed.state ?? null,
              decision: parsed.decision ?? null,
              dismissReason: parsed.dismissReason ?? null,
              title: parsed.title ?? parsed.query ?? null,
              updatedAt: ts,
            });
          }
        } catch {
          // ignore malformed JSON
        }
      }
      return samples;
    } finally {
      db.close();
    }
  },
};

interface PromptfooProviderOptions {
  id?: string;
  config?: {
    arm?: "memory_on" | "memory_off";
    liveExperienceStore?: boolean;
  };
}

/**
 * Promptfoo custom provider for local A/B comparison UI (`promptfoo eval` / `rw eval view`).
 */
export default class ExperienceMemoryPromptfooProvider {
  private readonly providerId: string;
  private readonly arm: "memory_on" | "memory_off";
  private readonly liveExperienceStore: boolean;

  constructor(options?: PromptfooProviderOptions) {
    this.arm = options?.config?.arm ?? "memory_on";
    this.providerId = options?.id ?? `experience-memory:${this.arm}`;
    this.liveExperienceStore = options?.config?.liveExperienceStore === true;
  }

  id(): string {
    return this.providerId;
  }

  async callApi(
    prompt: string,
    context?: { vars?: Record<string, unknown> },
  ): Promise<{ output: string; metadata?: Record<string, unknown> }> {
    if (this.arm === "memory_off") {
      return {
        output: JSON.stringify({
          arm: "memory_off",
          injectedIds: [],
          formattedBlock: "",
          prompt,
        }),
        metadata: { arm: "memory_off", injectedCount: 0 },
      };
    }

    const repoRoot = resolveRepoRoot();
    const clone = await prepareExperienceStoreClone(repoRoot, {
      liveExperienceStore: this.liveExperienceStore,
      label: "promptfoo",
    });
    try {
      const service = new ExperienceService(clone.storage);
      const injector = new ExperienceProactiveInjector(service);
      const hookEvent =
        context?.vars?.hookEvent === "ToolCompleted" ? "ToolCompleted" : "UserPromptSubmit";
      const t0 = performance.now();
      const injection = await injector.resolve(
        hookEvent === "ToolCompleted"
          ? {
              terminalSessionId: `pf-${Date.now()}`,
              agent: "codex",
              hookEvent: "ToolCompleted",
              toolName: "run_command",
              toolExecution: { isError: true, exitCode: 1 },
              toolResult: prompt,
            }
          : {
              terminalSessionId: `pf-${Date.now()}`,
              agent: "codex",
              hookEvent: "UserPromptSubmit",
              query: prompt,
            },
        repoRoot,
      );
      const hookLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
      const injectedIds = injection?.items.map((x) => x.id) ?? [];
      return {
        output: JSON.stringify({
          arm: "memory_on",
          hookLatencyMs,
          injectedIds,
          formattedBlock: injection?.formattedBlock ?? "",
        }),
        metadata: {
          arm: "memory_on",
          hookLatencyMs,
          injectedIds,
          recordCount: clone.recordCount,
        },
      };
    } finally {
      clone.cleanup();
    }
  }
}
