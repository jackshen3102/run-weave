import type {
  EvalCase,
  EvalSuiteModule,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import { runCodeReviewLiveCase, runCodeReviewLiveTerminalLoopCase } from "./live-runner.ts";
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
      const trials = await runCodeReviewReplayBatch(evalCase, trialIndex, totalTrials, ctx);
      return { trials };
    }
    if (evalCase.executionKind === "live_terminal") {
      const trials = await runCodeReviewLiveTerminalLoopCase(evalCase, trialIndex, totalTrials, ctx);
      return { trials };
    }
    const trials = await runCodeReviewLiveCase(evalCase, trialIndex, totalTrials, ctx);
    return { trials };
  },
};
