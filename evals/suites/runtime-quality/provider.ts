import type {
  EvalCase,
  EvalSuiteModule,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import { runRuntimeQualityLiveCase } from "./live-runner.ts";
import { runRuntimeQualityReplayCase } from "./replay-runner.ts";

export const suiteModule: EvalSuiteModule = {
  suite: "runtime-quality",
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    if (evalCase.executionKind === "snapshot_replay") {
      const trials = await runRuntimeQualityReplayCase(
        evalCase,
        trialIndex,
        totalTrials,
        ctx,
      );
      return { trials };
    }
    const trials = await runRuntimeQualityLiveCase(
      evalCase,
      trialIndex,
      totalTrials,
      ctx,
    );
    return { trials };
  },
};
