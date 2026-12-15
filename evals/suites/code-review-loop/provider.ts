import type {
  EvalCase,
  EvalSuiteModule,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import {
  isCapturedReviewReplayCase,
  runCapturedCodeReviewReplay,
} from "./captured-review-replay.ts";
import {
  runCodeReviewLiveCase,
  runCodeReviewLivePlanCrossProviderCase,
  runCodeReviewLiveTerminalLoopCase,
} from "./live-runner.ts";
import { runCodeReviewReplayBatch } from "./replay-runner.ts";

export const suiteModule: EvalSuiteModule = {
  suite: "code-review-loop",
  resolveExpectedLiveArms(evalCase) {
    return evalCase.executionKind === "live_terminal" ? ["live_terminal"] : [];
  },
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    if (evalCase.executionKind === "snapshot_replay") {
      const trials = isCapturedReviewReplayCase(evalCase)
        ? await runCapturedCodeReviewReplay(evalCase, trialIndex, totalTrials, ctx)
        : await runCodeReviewReplayBatch(evalCase, trialIndex, totalTrials, ctx);
      return { trials };
    }
    if (evalCase.executionKind === "live_terminal") {
      const trials =
        evalCase.input.extra?.reviewKind === "plan" || evalCase.id === "CRL-LIVE-005"
          ? await runCodeReviewLivePlanCrossProviderCase(evalCase, trialIndex, totalTrials, ctx)
          : await runCodeReviewLiveTerminalLoopCase(evalCase, trialIndex, totalTrials, ctx);
      return { trials };
    }
    const trials = await runCodeReviewLiveCase(evalCase, trialIndex, totalTrials, ctx);
    return { trials };
  },
};
