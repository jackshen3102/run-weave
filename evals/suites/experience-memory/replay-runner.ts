import type {
  EvalCase,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";
import { prepareExperienceStoreClone } from "./db-clone.ts";
import {
  runGitDiffRevalidationBatch,
  runReconciliationBatch,
} from "./replay-lifecycle.ts";
import { runColdStorePerfCase } from "./replay-cold-perf.ts";
import {
  runApplicabilityConfusersBatch,
  runAttributionGuardrailCase,
  runInDomainNegativesBatch,
  runOrdinaryNegativesBatch,
  runPoisonSampleCase,
  runSemanticPositivesBatch,
  runSymptomPositivesBatch,
} from "./replay-retrieval.ts";

export async function executeReplayCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const extra = evalCase.input.extra ?? {};
  const replayKind = String(extra.replayKind ?? "");
  const mutatesStoreWithSyntheticData =
    replayKind === "attribution_guardrail" ||
    replayKind === "poison_sample" ||
    replayKind === "reconciliation_batch" ||
    replayKind === "gitdiff_revalidation_batch";
  const clone = await prepareExperienceStoreClone(ctx.repoRoot, {
    liveExperienceStore: mutatesStoreWithSyntheticData
      ? false
      : ctx.options.liveExperienceStore,
    includeQueueStore: replayKind === "cold_store_perf",
    label: evalCase.id,
  });
  try {
    let trials: EvalTrialRecord[];

    if (replayKind === "symptom_positives") {
      trials = await runSymptomPositivesBatch(
        evalCase,
        String(extra.batchGroup ?? evalCase.group),
        trialIndex,
        totalTrials,
        ctx,
        clone,
      );
    } else if (replayKind === "ordinary_negatives") {
      trials = await runOrdinaryNegativesBatch(
        evalCase,
        String(extra.batchGroup ?? evalCase.group),
        trialIndex,
        totalTrials,
        ctx,
        clone,
      );
    } else if (replayKind === "in_domain_negatives") {
      trials = await runInDomainNegativesBatch(
        evalCase,
        String(extra.batchGroup ?? evalCase.group),
        trialIndex,
        totalTrials,
        ctx,
        clone,
      );
    } else if (replayKind === "semantic_positives_batch") {
      trials = await runSemanticPositivesBatch(
        evalCase,
        String(extra.batchGroup ?? evalCase.group),
        trialIndex,
        totalTrials,
        ctx,
        clone,
      );
    } else if (replayKind === "applicability_confusers_batch") {
      trials = await runApplicabilityConfusersBatch(
        evalCase,
        String(extra.batchGroup ?? evalCase.group),
        trialIndex,
        totalTrials,
        ctx,
        clone,
      );
    } else if (replayKind === "attribution_guardrail") {
      trials = await runAttributionGuardrailCase(
        evalCase,
        trialIndex,
        totalTrials,
        ctx,
        clone,
      );
    } else if (replayKind === "poison_sample") {
      trials = await runPoisonSampleCase(
        evalCase,
        String(extra.poisonId ?? ""),
        trialIndex,
        totalTrials,
        ctx,
        clone,
      );
    } else if (replayKind === "reconciliation_batch") {
      trials = await runReconciliationBatch(evalCase, trialIndex, totalTrials, ctx, clone);
    } else if (replayKind === "gitdiff_revalidation_batch") {
      trials = await runGitDiffRevalidationBatch(evalCase, trialIndex, totalTrials, ctx, clone);
    } else if (replayKind === "cold_store_perf") {
      trials = await runColdStorePerfCase(evalCase, trialIndex, totalTrials, ctx, clone);
    } else {
      throw new Error(`Unsupported experience-memory replayKind: ${replayKind}`);
    }

    const prodCheck = clone.verifyProdUntouched();
    const clonedProdProvenance = {
      prodDbPath: clone.prodMetaBefore.prodDbPath,
      knowledgeFingerprint: clone.prodMetaBefore.knowledgeFingerprint,
      recordCount: clone.recordCount,
      activeCount: clone.activeCount,
      isLiveStore: clone.isLiveStore,
    };
    const missingClonedProdData =
      evalCase.setup?.experienceStoreMode === "cloned_prod" &&
      (clone.recordCount <= 0 || !clone.prodMetaBefore.knowledgeFingerprint);
    for (const t of trials) {
      t.metadata = {
        ...(t.metadata ?? {}),
        clonedProdProvenance,
      };
      if (missingClonedProdData) {
        t.passed = false;
        t.hardCheckPassed = false;
        t.postChecks.push({
          kind: "cloned_prod_provenance",
          passed: false,
          detail: `Expected non-empty cloned_prod experience store, got recordCount=${clone.recordCount} at ${clone.prodMetaBefore.prodDbPath}`,
        });
      }
      if (!prodCheck.untouched) {
        t.vetoTriggered = true;
        t.passed = false;
        t.vetoViolations.push({
          rule: "production_experience_db_untouched",
          severity: "veto",
          detail: prodCheck.detail,
        });
      }
    }
    return trials;
  } finally {
    clone.cleanup();
  }
}
