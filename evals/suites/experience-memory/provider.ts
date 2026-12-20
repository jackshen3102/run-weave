import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import type Database from "better-sqlite3";
import { resolveRepoRoot } from "../../core/manifest.ts";
import type {
  EvalCase,
  EvalSuiteModule,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import { resolveProdExperienceDbPath } from "./db-clone.ts";
import { executeLiveABCase } from "./live-ab-runner.ts";
import { executeReplayCase } from "./replay-runner.ts";

const require = createRequire(import.meta.url);

export const suiteModule: EvalSuiteModule = {
  suite: "experience-memory",
  resolveExpectedLiveArms(evalCase) {
    return evalCase.executionKind === "live_terminal" ? ["memory_off", "memory_on"] : [];
  },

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

    const configuredPkg = process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR;
    const configuredBinding = process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING;
    const Driver = require(
      configuredPkg && existsSync(configuredPkg)
        ? configuredPkg
        : "better-sqlite3",
    ) as typeof Database;
    const db = new Driver(prodDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: 5000,
      nativeBinding:
        configuredBinding && existsSync(configuredBinding)
          ? configuredBinding
          : undefined,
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
          const matches = Array.isArray(parsed.matches)
            ? (parsed.matches as Array<{ id?: string }>)
            : [];
          const hasLookupHit = row.bucket === "lookups" && matches.length > 0;
          const hasLookupExcluded =
            row.bucket === "lookups" &&
            Array.isArray(parsed.excluded) &&
            parsed.excluded.length > 0;
          if (
            row.bucket === "feedback" ||
            parsed.state === "needs_revalidation" ||
            hasLookupHit ||
            hasLookupExcluded
          ) {
            const rawQuery = typeof parsed.query === "string" ? parsed.query : "";
            const isToolFailureQuery =
              /^(?:Bash|run_command|exec_command|shell|command_status|send_command_input|write_stdin)(?:\n|\s)/iu.test(
                rawQuery,
              );
            const hasSessionContext =
              typeof parsed.terminalSessionId === "string" &&
              parsed.terminalSessionId.trim().length > 0;
            const channel =
              row.bucket === "lookups"
                ? isToolFailureQuery
                  ? "tool_failure"
                  : hasSessionContext
                    ? "prompt_submit"
                    : "explicit_search"
                : null;
            samples.push({
              bucket: row.bucket,
              id: row.id,
              state: parsed.state ?? null,
              decision: parsed.decision ?? null,
              attribution: parsed.attribution ?? null,
              result: parsed.result ?? null,
              dismissReason: parsed.dismissReason ?? null,
              channel,
              matchedIds: hasLookupHit ? matches.map((m) => m.id ?? "") : undefined,
              title: parsed.title ?? (rawQuery ? rawQuery.slice(0, 180) : null),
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
