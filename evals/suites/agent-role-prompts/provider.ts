import type {
  EvalCase,
  EvalSuiteModule,
  SuiteCaseExecutionResult,
  SuiteExecutionContext,
} from "../../core/types.ts";
import { runAgentRoleLiveCase } from "./live-runner.ts";
import { runAgentRoleReplayBatch } from "./replay-runner.ts";

export const suiteModule: EvalSuiteModule = {
  suite: "agent-role-prompts",
  async executeCase(
    evalCase: EvalCase,
    trialIndex: number,
    totalTrials: number,
    ctx: SuiteExecutionContext,
  ): Promise<SuiteCaseExecutionResult> {
    if (evalCase.executionKind === "snapshot_replay") {
      const trials = await runAgentRoleReplayBatch(
        evalCase,
        trialIndex,
        totalTrials,
        ctx,
      );
      return { trials };
    }
    const trials = await runAgentRoleLiveCase(
      evalCase,
      trialIndex,
      totalTrials,
      ctx,
    );
    return { trials };
  },
};
