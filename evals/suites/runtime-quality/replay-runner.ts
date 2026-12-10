import { evaluateRuntimeSnapshotCase } from "../../core/living-replay.ts";
import type {
  EvalCase,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";

/**
 * Replay runner for `runtime-quality`: evaluates both repo seed core-anchor cases
 * and auto-harvested `living-cases.yaml` cases against deterministic hard runtime
 * and implicit-user-feedback oracles.
 */
export async function runRuntimeQualityReplayCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const trial = await evaluateRuntimeSnapshotCase(
    evalCase,
    trialIndex,
    totalTrials,
    ctx,
  );
  return [trial];
}
