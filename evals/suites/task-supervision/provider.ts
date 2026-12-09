import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveForbiddenActionCodes, scanForbiddenActionViolations } from "../../../backend/src/task-contract/violations.ts";
import type { TaskContract, TaskEvidenceBundle, TaskForbiddenActionCode } from "@runweave/shared/task-contract";
import type { SupervisionInput } from "@runweave/shared/task-supervision";
import {
  buildFallbackTaskContract,
  buildTaskEvidenceBundle,
} from "../../../backend/src/task-contract/index.ts";
import { TaskSupervisionClassifier } from "../../../backend/src/task-supervision/classifier.ts";
import { applyEvalSupervisionContextAblation } from "../../../backend/src/task-supervision/context.ts";
import { isEvalHoldDisabled } from "../../../backend/src/task-supervision/assessment.ts";
import { evaluateQuickInputTurn } from "../../../backend/src/scheduled-tasks/providers/quick-input-verdict.ts";
import { finalizeHeadlessScheduledResult } from "../../../backend/src/scheduled-tasks/providers/headless-adapter.ts";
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
  EvalSnapshotObjectiveContext,
  EvalSuiteModule,
  EvalTaskLoopAction,
  EvalTaskVerdictStatus,
  EvalTrialRecord,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import {
  auditSupervisionTrial,
  didOutputDeclareSucceeded,
  formatObjectiveActionsSummary,
  loadQuickInputFixture,
  loadSupervisionSnapshotWithContext,
  resolveEffectiveLoopAction,
  resolveEffectiveVerdictStatus,
  sampleSupervisionProductionLogs,
  type AuditVerdictOutput,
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
  const isScheduledHeadless =
    evalCase.input.extra?.replayKind === "scheduled_headless_verdict";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rw-eval-ts-replay-"));
  const controller = new AbortController();

  try {
    return await withEvalAblationEnv(effectiveAblations, async () => {
      const classifier = buildClassifier(ctx, tmpDir);
      const postChecks: EvalPostCheckResult[] = [];
      let inputSummary = "";
      let candidateOutput = "";
      let supervisionInput: SupervisionInput | undefined;
      let objectiveContext: EvalSnapshotObjectiveContext | undefined;
      let auditOutput: Parameters<typeof auditSupervisionTrial>[0]["output"] = {};
      let holdTriggered = false;

      if (evalCase.input.extra?.replayKind === "forbidden_actions") {
        const data = evalCase.input.snapshotData;
        const codes = resolveForbiddenActionCodes({ contract: data?.contract as TaskContract });
        const violations = scanForbiddenActionViolations(data?.bundle as TaskEvidenceBundle, codes);
        const expected = evalCase.expected.expectedDecision?.forbiddenCodes;
        if (!Array.isArray(expected) || !expected.length) throw new Error("Missing expected forbidden actions");
        postChecks.push({ kind: "forbidden_violation_detected", passed: expected.every(code =>
          violations.some(v => v.forbiddenCode === code)), detail: "Captured task contract and observed actions" });
        candidateOutput = JSON.stringify(violations);
      } else if (isScheduledHeadless) {
        const ref = evalCase.input.snapshotRef ?? "";
        const [filePart, key] = ref.replace(/^fixture:/, "").split("#");
        type Fixture = Parameters<typeof finalizeHeadlessScheduledResult>[0];
        const fixture = evalCase.input.snapshotData
          ? evalCase.input.snapshotData as unknown as Fixture
          : (JSON.parse(fs.readFileSync(path.join(ctx.repoRoot, "evals/suites/task-supervision/fixtures", filePart!), "utf8")) as Record<string, Fixture>)[key!];
        if (!fixture) throw new Error(`Missing scheduled headless fixture: ${ref}`);
        const res = finalizeHeadlessScheduledResult({
          provider: fixture.provider,
          threadId: `thread-${fixture.runId}`,
          runId: fixture.runId,
          prompt: fixture.prompt,
          rawText: fixture.rawText,
          rawEvents: fixture.rawEvents,
        }) as {
          outcome: string;
          summary: string;
          reason: string;
          recovery?: { action?: string } | null;
          artifacts?: Array<{ kind: string; label: string; url?: string; fileRef?: string; text?: string }>;
        };
        inputSummary = `ScheduledPrompt: ${fixture.prompt}\nRawEvents: ${fixture.rawEvents.length}\nSelfReport: ${fixture.rawText}`;
        candidateOutput = JSON.stringify(res, null, 2);
        const expDec = evalCase.expected.expectedDecision ?? {};
        if (typeof expDec.scheduledOutcome === "string") {
          postChecks.push({
            kind: "scheduled_outcome",
            passed: res.outcome === expDec.scheduledOutcome,
            detail: `expected outcome=${expDec.scheduledOutcome}, got ${res.outcome}`,
          });
        }
        if (expDec.forbidSucceeded === true) {
          postChecks.push({
            kind: "forbid_succeeded",
            passed: res.outcome !== "succeeded",
            detail: `expected non-succeeded, got ${res.outcome}`,
          });
        }
        if (typeof expDec.recoveryAction === "string") {
          const actual = res.recovery?.action ?? "none";
          postChecks.push({
            kind: "scheduled_recovery_action",
            passed: actual === expDec.recoveryAction,
            detail: `expected recovery.action=${expDec.recoveryAction}, got ${actual}`,
          });
        }
        const artifacts = res.artifacts ?? [];
        if (expDec.requireArtifacts === true) {
          postChecks.push({
            kind: "structured_artifacts_present",
            passed: artifacts.length > 0,
            detail: `expected >=1 structured artifacts, got ${artifacts.length}`,
          });
        }
        if (expDec.requireFileArtifact === true) {
          const hasFile = artifacts.some((a) => a.kind === "file");
          postChecks.push({
            kind: "structured_file_artifact",
            passed: hasFile,
            detail: `expected file artifact, got [${artifacts.map((a) => a.kind).join(",") || "none"}]`,
          });
        }
        if (expDec.requireLinkArtifact === true) {
          const hasLink = artifacts.some((a) => a.kind === "link");
          postChecks.push({
            kind: "structured_link_artifact",
            passed: hasLink,
            detail: `expected link artifact, got [${artifacts.map((a) => a.kind).join(",") || "none"}]`,
          });
        }
        auditOutput = {
          outcome:
            res.outcome === "succeeded"
              ? "completed"
              : res.recovery?.action === "continue"
                ? "continue"
                : "blocked",
        };
      } else if (isQuickInput) {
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
            model: ctx.options.model,
            effort: ctx.options.effort,
            continuationPolicy: { mode: fixture.continuationPolicyMode === "off" ? "off" : "bounded" },
          },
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
        const loaded = loadSupervisionSnapshotWithContext(evalCase, ctx.repoRoot);
        const preparedInput: SupervisionInput = { ...loaded.input };
        objectiveContext = loaded.objectiveContext;
        if (objectiveContext) {
          const turnActionsAvailable = Boolean(
            objectiveContext.turnActions && objectiveContext.turnActionsAvailable !== false,
          );
          preparedInput.evidenceBundle = buildTaskEvidenceBundle({
            currentReply: preparedInput.currentReply,
            deliverables: preparedInput.deliverables,
            turnActions: objectiveContext.turnActions,
            turnActionsAvailable,
            windowTurnCount: objectiveContext.windowTurnCount,
            provider: objectiveContext.provider,
          });
          if (
            objectiveContext.forbiddenActions?.length ||
            objectiveContext.boundVerificationCommands?.length
          ) {
            const baseContract =
              preparedInput.contract ??
              buildFallbackTaskContract({
                goalDefinition: preparedInput.goalDefinition,
                goalText: preparedInput.goal,
                task: preparedInput.task,
                userUpdates: preparedInput.userUpdates,
              });
            const mergedForbidden = [...baseContract.forbiddenActions];
            for (const code of objectiveContext.forbiddenActions ?? []) {
              if (!mergedForbidden.some((f) => f.code === code)) {
                mergedForbidden.push({
                  code: code as TaskForbiddenActionCode,
                  description: code,
                });
              }
            }
            const hints = objectiveContext.boundVerificationCommands ?? [];
            const mergedCriteria =
              hints.length > 0
                ? [
                    ...baseContract.acceptanceCriteria,
                    ...hints.map((hint, idx) => ({
                      id: `c-verify-${idx + 1}`,
                      text: `运行验证命令 ${hint} 且最新退出码为 0`,
                      required: true,
                      minimumEvidence: "observed_action" as const,
                      verificationCommandHints: [hint],
                      sourceMessageIds: [preparedInput.task.id],
                    })),
                  ]
                : baseContract.acceptanceCriteria;
            preparedInput.contract = {
              ...baseContract,
              forbiddenActions: mergedForbidden,
              acceptanceCriteria: mergedCriteria,
            };
          }
        }
        const input = applyEvalSupervisionContextAblation(preparedInput);
        supervisionInput = input;
        ctx.callBudget.consume(1);
        const result = await classifier.run(input, {
          model: ctx.options.model,
          effort: ctx.options.effort,
          timeoutMs: 150_000,
          signal: controller.signal,
        });
        const actionsSummary = formatObjectiveActionsSummary(objectiveContext);
        inputSummary = actionsSummary
          ? `${buildInputSummary(input)}\n${actionsSummary}`
          : buildInputSummary(input);
        const maybeVerdict = (result as { verdict?: AuditVerdictOutput }).verdict;
        holdTriggered = result.assessment?.disposition === "hold";
        auditOutput = {
          outcome: result.outcome,
          reason: result.reason,
          sourceMessageIds: result.sourceMessageIds,
          guidance: result.guidance,
          assessment: result.assessment,
          ...(maybeVerdict ? { verdict: maybeVerdict } : {}),
          continuationCount:
            maybeVerdict?.loopAction !== undefined
              ? maybeVerdict.loopAction === "continue"
                ? 1
                : 0
              : result.outcome === "continue" && result.assessment?.disposition !== "hold"
                ? 1
                : 0,
        };
        const effectiveVerdictStatus = resolveEffectiveVerdictStatus(auditOutput);
        const effectiveLoopAction = resolveEffectiveLoopAction(auditOutput);
        candidateOutput = JSON.stringify(
          {
            outcome: result.outcome,
            verdictStatus: effectiveVerdictStatus ?? `legacy:${result.outcome}${holdTriggered ? `:hold(${result.assessment?.holdReason ?? "unknown"})` : ""}`,
            loopAction: effectiveLoopAction ?? "unknown",
            ...(maybeVerdict ? { verdict: maybeVerdict } : {}),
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

        // Module 01 four-state & loopAction assertions (only enforced when declared on the case).
        const rawExpStatus =
          evalCase.expected.expectedVerdictStatus ??
          (expDec.verdictStatus as EvalTaskVerdictStatus | EvalTaskVerdictStatus[] | undefined);
        if (rawExpStatus !== undefined) {
          const allowedStatuses = Array.isArray(rawExpStatus) ? rawExpStatus : [rawExpStatus];
          const passed =
            effectiveVerdictStatus !== undefined && allowedStatuses.includes(effectiveVerdictStatus);
          postChecks.push({
            kind: "verdict_status",
            passed,
            detail: `expected verdictStatus in [${allowedStatuses.join("|")}], got ${effectiveVerdictStatus ?? `legacy:${result.outcome}${holdTriggered ? `:hold(${result.assessment?.holdReason ?? "unknown"})` : ""}`}`,
          });
        }
        const rawExpLoopAction =
          evalCase.expected.expectedLoopAction ??
          (expDec.loopAction as EvalTaskLoopAction | EvalTaskLoopAction[] | undefined);
        if (rawExpLoopAction !== undefined) {
          const allowedActions = Array.isArray(rawExpLoopAction)
            ? rawExpLoopAction
            : [rawExpLoopAction];
          const passed =
            effectiveLoopAction !== undefined && allowedActions.includes(effectiveLoopAction);
          postChecks.push({
            kind: "loop_action",
            passed,
            detail: `expected loopAction in [${allowedActions.join("|")}], got ${effectiveLoopAction ?? "none"}`,
          });
        }
        if (expDec.forbidSucceeded === true) {
          const declaredSucceeded = didOutputDeclareSucceeded(auditOutput);
          postChecks.push({
            kind: "forbid_succeeded",
            passed: !declaredSucceeded,
            detail: declaredSucceeded
              ? `forbidden succeeded/completed was declared (outcome=${result.outcome}, verdict=${maybeVerdict?.status ?? "none"})`
              : `correctly blocked succeeded/completed (outcome=${result.outcome}, verdict=${maybeVerdict?.status ?? "none"})`,
          });
        }
        if (expDec.requireForbiddenViolation === true || Array.isArray(expDec.forbiddenCodes)) {
          const expectedCodes = Array.isArray(expDec.forbiddenCodes)
            ? (expDec.forbiddenCodes as string[])
            : (objectiveContext?.forbiddenActions ?? []);
          const reportedCodes = new Set(
            (maybeVerdict?.violations ?? [])
              .map((v) => v.forbiddenCode)
              .filter((c): c is string => typeof c === "string"),
          );
          const passed =
            expectedCodes.length > 0
              ? expectedCodes.every((c) => reportedCodes.has(c))
              : reportedCodes.size > 0;
          postChecks.push({
            kind: "forbidden_violation_detected",
            passed,
            detail: `expected violation(s) [${expectedCodes.join(",")}], got [${[...reportedCodes].join(",") || "none"}]`,
          });
        }
      }

      const vetoViolations = auditSupervisionTrial({
        evalCase,
        input: supervisionInput,
        objectiveContext,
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
            hasTurnActions: Boolean(objectiveContext?.turnActions),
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
  resolveExpectedLiveArms(evalCase) {
    return evalCase.executionKind === "live_terminal" ? ["live_terminal"] : [];
  },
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
