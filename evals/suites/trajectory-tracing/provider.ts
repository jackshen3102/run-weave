import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  evaluateCaseRubrics,
  isJudgeSkipped,
  selectDefaultHeterogeneousJudge,
  type ModelCliProvider,
} from "../../core/judge.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalSuiteModule,
  EvalTrialRecord,
  RubricJudgeResult,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import { isDigestAblated, runLiveScenario } from "./live-scenarios.ts";
import { runReplayScenario, type ScenarioOutcome } from "./replay-scenarios.ts";

export const suiteModule: EvalSuiteModule = {
  suite: "trajectory-tracing",
  resolveExpectedLiveArms(evalCase) {
    return evalCase.executionKind === "live_terminal" ? ["live_terminal"] : [];
  },
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    const tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), `rw-tt-${evalCase.id}-`)),
    );
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const ablated = isDigestAblated(ctx);
    const arm =
      evalCase.executionKind === "snapshot_replay"
        ? "replay"
        : evalCase.executionKind === "live_terminal"
          ? "live_terminal"
          : ablated
            ? "ablation_no_trajectory_digest"
            : "with_trajectory_digest";

    try {
      let outcome: ScenarioOutcome;
      const replayScenario =
        typeof evalCase.input.extra?.scenario === "string"
          ? evalCase.input.extra.scenario
          : undefined;
      const liveScenario =
        typeof evalCase.input.extra?.liveScenario === "string"
          ? evalCase.input.extra.liveScenario
          : undefined;

      if (evalCase.executionKind === "snapshot_replay" && replayScenario) {
        outcome = await runReplayScenario(evalCase, replayScenario, tmpDir);
      } else if (liveScenario) {
        outcome = await runLiveScenario(evalCase, liveScenario, tmpDir, trialIndex, ctx);
      } else {
        outcome = {
          passed: false,
          detail: `Unsupported trajectory-tracing case "${evalCase.id}": missing input.extra.scenario or input.extra.liveScenario`,
          candidateOutput: "",
        };
      }

      const vetoViolations = [...(outcome.vetoViolations ?? [])];
      let rubricResults: RubricJudgeResult[] = [];
      let rubricPassed = true;
      const skipJudge =
        evalCase.executionKind === "snapshot_replay" ||
        isJudgeSkipped(ctx.options.skipJudge) ||
        !(evalCase.expected.rubricChecks?.length);

      if (!skipJudge && evalCase.expected.rubricChecks?.length) {
        const defaultJudge = selectDefaultHeterogeneousJudge(ctx.options.provider);
        const judgeProvider = (ctx.options.judgeProvider ?? defaultJudge.provider) as ModelCliProvider;
        const judgeModel = ctx.options.judgeModel ?? defaultJudge.model;
        rubricResults = await evaluateCaseRubrics({
          dimensions: evalCase.expected.rubricChecks,
          rubrics: ctx.rubrics,
          exemplars: ctx.exemplars,
          fewShot: ctx.options.fewShot,
          inputSummary: outcome.inputSummary ?? evalCase.title ?? evalCase.id,
          candidateOutput: outcome.candidateOutput,
          judgeProvider,
          judgeModel,
          callBudget: ctx.callBudget,
          skipJudge: false,
        });
        for (const r of rubricResults) {
          if (r.verdict === "veto_fail") {
            vetoViolations.push({
              rule: `rubric_veto:${r.dimension}`,
              severity: "veto",
              detail: r.reason,
            });
          }
          if (r.verdict !== "pass") {
            rubricPassed = false;
          }
        }
      }

      const vetoTriggered = vetoViolations.length > 0;
      const hardCheckPassed = outcome.passed && !vetoTriggered;
      const passed = hardCheckPassed && rubricPassed;
      const postChecks: EvalPostCheckResult[] = [
        {
          kind:
            evalCase.executionKind === "snapshot_replay"
              ? "trajectory_replay_assertion"
              : "trajectory_live_assertion",
          passed: outcome.passed,
          detail: outcome.detail,
        },
      ];

      const trial: EvalTrialRecord = {
        runId: ctx.runId,
        suite: "trajectory-tracing",
        caseId: evalCase.id,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: Boolean(evalCase.flakyWatch),
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        arm,
        executionKind: evalCase.executionKind,
        executionPolicy: evalCase.executionKind === "snapshot_replay" ? "none" : "full-access",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed,
        hardCheckPassed,
        rubricPassed,
        judgeSkipped: skipJudge,
        vetoTriggered,
        vetoViolations,
        postChecks,
        rubricResults,
        candidateOutput: outcome.candidateOutput,
        inputSummary: outcome.inputSummary ?? evalCase.title ?? evalCase.id,
        ...(outcome.artifacts ? { artifacts: outcome.artifacts } : {}),
        metrics: {
          latencyMs: Math.round(performance.now() - t0),
          ...(outcome.inputTokens !== undefined ? { inputTokens: outcome.inputTokens } : {}),
          ...(outcome.outputTokens !== undefined ? { outputTokens: outcome.outputTokens } : {}),
          ...(outcome.totalTokens !== undefined ? { totalTokens: outcome.totalTokens } : {}),
          ...(outcome.metricsExtra ? { extra: outcome.metricsExtra } : {}),
        },
      };
      return { trials: [trial] };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  },
};
