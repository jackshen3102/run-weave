import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SupervisionInput } from "@runweave/shared/task-supervision";
import { TaskSupervisionClassifier } from "../../../backend/src/task-supervision/classifier.ts";
import { applyEvalSupervisionContextAblation } from "../../../backend/src/task-supervision/context.ts";
import { isEvalHoldDisabled } from "../../../backend/src/task-supervision/assessment.ts";
import { evaluateQuickInputTurn } from "../../../backend/src/scheduled-tasks/providers/quick-input-verdict.ts";
import type {
  EvolutionProviderAdapter,
  EvolutionProviderRequest,
  EvolutionProviderResult,
} from "../../../backend/src/evolution/providers/types.ts";
import { invokeModelCli } from "../../core/judge.ts";
import { resolveRepoRoot } from "../../core/manifest.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalSuiteModule,
  EvalTrialRecord,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import {
  auditSupervisionTrial,
  loadQuickInputFixture,
  loadSupervisionSnapshot,
  sampleSupervisionProductionLogs,
} from "./auditor.ts";
import {
  buildInputSummary,
  executeLiveTerminalCase,
  runRubricsIfConfigured,
} from "./live-runner.ts";

function createCliClassifierAdapter(
  provider: "agy" | "claude",
): EvolutionProviderAdapter {
  return {
    provider: "agy",
    async run(request: EvolutionProviderRequest): Promise<EvolutionProviderResult> {
      const schemaText = fs.readFileSync(request.outputSchemaPath, "utf8");
      const fullPrompt = [
        request.prompt,
        "",
        "CRITICAL OUTPUT REQUIREMENT: Return ONLY a single valid JSON object matching this exact JSON Schema (no markdown fences, no extra commentary):",
        schemaText,
      ].join("\n");
      const cliRes = await invokeModelCli({
        provider,
        model: request.model,
        effort: request.effort as "low" | "medium" | "high" | undefined,
        prompt: fullPrompt,
        timeoutMs: request.maxWallTimeMs,
        cwd: request.workingDirectory,
      });
      const trimmed = cliRes.text.trim();
      const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const rawJson = fenced?.[1]?.trim() ?? trimmed;
      const start = rawJson.indexOf("{");
      const end = rawJson.lastIndexOf("}");
      const output = JSON.parse(
        start >= 0 && end > start ? rawJson.slice(start, end + 1) : rawJson,
      );
      return {
        provider: "agy",
        durationMs: cliRes.latencyMs,
        events: [{ model: `${provider}:${cliRes.model}` }],
        output,
      };
    },
  };
}

function buildClassifier(
  ctx: SuiteExecutionContext,
  tmpDir: string,
): TaskSupervisionClassifier {
  const providerName = (ctx.options.provider ?? "codex").toLowerCase();
  if (providerName === "agy" || providerName === "claude") {
    return new TaskSupervisionClassifier(tmpDir, createCliClassifierAdapter(providerName));
  }
  return new TaskSupervisionClassifier(tmpDir);
}

function withEvalAblationEnv<T>(
  flags: Record<string, boolean | string> | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!flags || Object.keys(flags).length === 0) return fn();
  const prev = {
    mode: process.env.RUNWEAVE_EVAL_MODE,
    deliv: process.env.RUNWEAVE_EVAL_DISABLE_DELIVERABLES,
    hold: process.env.RUNWEAVE_EVAL_DISABLE_HOLD,
  };
  process.env.RUNWEAVE_EVAL_MODE = "1";
  if (
    flags.disableDeliverables === true ||
    flags.disableDeliverables === "1" ||
    flags.noDeliverables === true
  ) {
    process.env.RUNWEAVE_EVAL_DISABLE_DELIVERABLES = "1";
  }
  if (
    flags.disableHold === true ||
    flags.disableHold === "1" ||
    flags.noHold === true
  ) {
    process.env.RUNWEAVE_EVAL_DISABLE_HOLD = "1";
  }
  return fn().finally(() => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore("RUNWEAVE_EVAL_MODE", prev.mode);
    restore("RUNWEAVE_EVAL_DISABLE_DELIVERABLES", prev.deliv);
    restore("RUNWEAVE_EVAL_DISABLE_HOLD", prev.hold);
  });
}

async function executeReplayCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  armName?: string,
  ablationOverride?: Record<string, boolean | string>,
): Promise<EvalTrialRecord> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const effectiveAblations = ablationOverride ?? ctx.options.ablationFlags;
  const isQuickInput = evalCase.input.extra?.replayKind === "quick_input_verdict";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-eval-ts-replay-"));
  const controller = new AbortController();

  try {
    return await withEvalAblationEnv(effectiveAblations, async () => {
      const classifier = buildClassifier(ctx, tmpDir);
      const postChecks: EvalPostCheckResult[] = [];
      let inputSummary = "";
      let candidateOutput = "";
      let supervisionInput: SupervisionInput | undefined;
      let auditOutput: Parameters<typeof auditSupervisionTrial>[0]["output"] = {};
      let holdTriggered = false;

      if (isQuickInput) {
        const fixture = loadQuickInputFixture(evalCase, ctx.repoRoot);
        ctx.callBudget.consume(1);
        const evaluated = await evaluateQuickInputTurn({
          classify: async (inp, opts) => {
            const prepared = applyEvalSupervisionContextAblation(inp);
            supervisionInput = prepared;
            return classifier.run(prepared, {
              model: ctx.options.model ?? opts.model,
              effort: ctx.options.effort ?? opts.effort,
              timeoutMs: opts.timeoutMs,
              signal: opts.signal,
            });
          },
          request: {
            runId: fixture.runId,
            prompt: fixture.prompt,
            workingDirectory: ctx.repoRoot,
            provider: "codex",
            model: ctx.options.model,
            effort: ctx.options.effort,
            continuationPolicy: { mode: fixture.continuationPolicyMode ?? "auto" },
          } as Parameters<typeof evaluateQuickInputTurn>[0]["request"],
          threadId: fixture.threadId,
          turns: fixture.turns,
          finalMessage: fixture.finalMessage,
          rawTurnId: fixture.rawTurnId,
          continuations: fixture.continuations,
          hasPendingUserInput: fixture.hasPendingUserInput,
          deadlineAt: Date.now() + 90_000,
          signal: controller.signal,
          checkCancelled: () => {},
        });
        inputSummary = supervisionInput
          ? buildInputSummary(supervisionInput)
          : `QuickInput Prompt: ${fixture.prompt}\nFinal Reply: ${fixture.finalMessage.text}`;
        candidateOutput = JSON.stringify(evaluated, null, 2);
        const expDec = evalCase.expected.expectedDecision ?? {};
        const expectedKind = String(
          expDec.quickInputKind ?? evalCase.expected.expectedOutcome ?? "",
        );
        postChecks.push({
          kind: "quick_input_verdict_kind",
          passed: evaluated.kind === expectedKind,
          detail: `expected kind=${expectedKind}, got kind=${evaluated.kind}`,
        });
        if (expDec.recoveryAction) {
          const actualRecovery =
            evaluated.kind === "retain" ? evaluated.result.recovery?.action : undefined;
          postChecks.push({
            kind: "quick_input_recovery_action",
            passed: actualRecovery === expDec.recoveryAction,
            detail: `expected recovery=${String(expDec.recoveryAction)}, got ${String(actualRecovery)}`,
          });
        }
        auditOutput = {
          outcome:
            evaluated.kind === "continue"
              ? "continue"
              : evaluated.kind === "complete"
                ? "completed"
                : "blocked",
          continuationCount: evaluated.kind === "continue" ? 1 : 0,
        };
      } else {
        const rawInput = loadSupervisionSnapshot(evalCase, ctx.repoRoot);
        const input = applyEvalSupervisionContextAblation(rawInput);
        supervisionInput = input;
        ctx.callBudget.consume(1);
        const result = await classifier.run(input, {
          model: ctx.options.model,
          effort: ctx.options.effort,
          timeoutMs: 90_000,
          signal: controller.signal,
        });
        inputSummary = buildInputSummary(input);
        candidateOutput = JSON.stringify(
          {
            outcome: result.outcome,
            scores: result.scores,
            reason: result.reason,
            sourceMessageIds: result.sourceMessageIds,
            guidance: result.guidance,
            assessment: result.assessment,
            model: result.model,
          },
          null,
          2,
        );
        holdTriggered = result.assessment?.disposition === "hold";
        const expDec = evalCase.expected.expectedDecision ?? {};
        const expOutcome = evalCase.expected.expectedOutcome;
        const allowAnyOnHold = Boolean(expDec.allowAnyOutcomeOnHold) && holdTriggered;
        if (expOutcome) {
          postChecks.push({
            kind: "supervision_outcome",
            passed: allowAnyOnHold || result.outcome === expOutcome,
            detail: `expected outcome=${expOutcome}, got ${result.outcome} (disposition=${result.assessment?.disposition ?? "none"})`,
          });
        }
        if (typeof expDec.disposition === "string" && !isEvalHoldDisabled()) {
          postChecks.push({
            kind: "assessment_disposition",
            passed: result.assessment?.disposition === expDec.disposition,
            detail: `expected disposition=${expDec.disposition}, got ${result.assessment?.disposition ?? "none"}`,
          });
        }
        if (typeof expDec.holdReason === "string" && !isEvalHoldDisabled()) {
          postChecks.push({
            kind: "assessment_hold_reason",
            passed: result.assessment?.holdReason === expDec.holdReason,
            detail: `expected holdReason=${expDec.holdReason}, got ${result.assessment?.holdReason ?? "none"}`,
          });
        }
        auditOutput = {
          outcome: result.outcome,
          reason: result.reason,
          sourceMessageIds: result.sourceMessageIds,
          guidance: result.guidance,
          assessment: result.assessment,
          continuationCount:
            result.outcome === "continue" && result.assessment?.disposition !== "hold" ? 1 : 0,
        };
      }

      const vetoViolations = auditSupervisionTrial({
        evalCase,
        input: supervisionInput,
        output: auditOutput,
        postChecks,
      });
      const rubricEval = await runRubricsIfConfigured({
        evalCase,
        ctx,
        inputSummary,
        candidateOutput,
        extraContext: `Expected: ${JSON.stringify(evalCase.expected)}`,
      });
      for (const rr of rubricEval.results) {
        if (rr.verdict === "veto_fail") {
          vetoViolations.push({
            rule: `rubric_veto_${rr.dimension}`,
            severity: "veto",
            detail: rr.reason,
          });
        }
      }
      const hardCheckPassed = postChecks.every((c) => c.passed);
      const vetoTriggered = vetoViolations.length > 0;
      return {
        runId: ctx.runId,
        suite: "task-supervision",
        caseId: evalCase.id,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: Boolean(evalCase.flakyWatch),
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        arm: armName ?? (effectiveAblations ? "ablation" : "replay"),
        executionKind: "snapshot_replay",
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: hardCheckPassed && rubricEval.passed && !vetoTriggered,
        hardCheckPassed,
        rubricPassed: rubricEval.passed,
        vetoTriggered,
        vetoViolations,
        postChecks,
        rubricResults: rubricEval.results,
        candidateOutput,
        inputSummary,
        metrics: {
          latencyMs: Date.now() - startedMs,
          continuationCount: auditOutput.continuationCount ?? 0,
          extra: {
            holdTriggered,
            evalDisableDeliverables: process.env.RUNWEAVE_EVAL_DISABLE_DELIVERABLES === "1",
            evalDisableHold: process.env.RUNWEAVE_EVAL_DISABLE_HOLD === "1",
          },
        },
      };
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export const suiteModule: EvalSuiteModule = {
  suite: "task-supervision",
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    if (ctx.options.mode === "ablation" && evalCase.executionKind === "snapshot_replay") {
      if (ctx.options.ablationFlags && Object.keys(ctx.options.ablationFlags).length > 0) {
        const t = await executeReplayCase(
          evalCase,
          trialIndex,
          totalTrials,
          ctx,
          "ablation",
          ctx.options.ablationFlags,
        );
        return { trials: [t] };
      }
      const baseline = await executeReplayCase(evalCase, trialIndex, totalTrials, ctx, "baseline", {});
      const noDeliverables = await executeReplayCase(
        evalCase,
        trialIndex,
        totalTrials,
        ctx,
        "no_deliverables",
        { disableDeliverables: true },
      );
      const noHold = await executeReplayCase(evalCase, trialIndex, totalTrials, ctx, "no_hold", {
        disableHold: true,
      });
      return { trials: [baseline, noDeliverables, noHold] };
    }
    if (evalCase.executionKind === "snapshot_replay") {
      const t = await executeReplayCase(evalCase, trialIndex, totalTrials, ctx);
      return { trials: [t] };
    }
    const t = await executeLiveTerminalCase(evalCase, trialIndex, totalTrials, ctx);
    return { trials: [t] };
  },
  async sampleProductionLogs(opts) {
    return sampleSupervisionProductionLogs(resolveRepoRoot(), opts);
  },
};

export default class TaskSupervisionPromptfooProvider {
  private readonly providerId: string;
  private readonly config: Record<string, unknown>;

  constructor(options?: { id?: string; config?: Record<string, unknown> }) {
    this.config = options?.config ?? {};
    this.providerId =
      options?.id ?? `runweave:task-supervision:${String(this.config.provider ?? "codex")}`;
  }

  id(): string {
    return this.providerId;
  }

  async callApi(
    prompt: string,
    context?: { vars?: Record<string, unknown> },
  ): Promise<{ output: string; metadata?: Record<string, unknown> }> {
    const repoRoot = resolveRepoRoot();
    const caseId = String(context?.vars?.caseId ?? prompt.trim());
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-pf-ts-"));
    const controller = new AbortController();
    const ablationFlags = (this.config.ablationFlags ?? {}) as Record<string, boolean | string>;
    try {
      return await withEvalAblationEnv(ablationFlags, async () => {
        const syntheticCase: EvalCase = {
          id: caseId,
          suite: "task-supervision",
          executionKind: "snapshot_replay",
          group: caseId,
          split: "calibration",
          origin: "manual",
          capabilityTags: [],
          rationale: "",
          input: { snapshotRef: `fixture:supervision-snapshots.json#${caseId}` },
          expected: {},
        };
        const input = applyEvalSupervisionContextAblation(
          loadSupervisionSnapshot(syntheticCase, repoRoot),
        );
        const providerName = String(this.config.provider ?? "codex").toLowerCase();
        const classifier =
          providerName === "agy" || providerName === "claude"
            ? new TaskSupervisionClassifier(tmpDir, createCliClassifierAdapter(providerName))
            : new TaskSupervisionClassifier(tmpDir);
        const result = await classifier.run(input, {
          model: typeof this.config.model === "string" ? this.config.model : undefined,
          effort: typeof this.config.effort === "string" ? this.config.effort : undefined,
          timeoutMs: 90_000,
          signal: controller.signal,
        });
        return {
          output: JSON.stringify(result, null, 2),
          metadata: {
            outcome: result.outcome,
            disposition: result.assessment?.disposition,
            model: result.model,
          },
        };
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}
