import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { ExperienceLearningRuntime } from "../../../backend/src/experience/learning-runtime";
import { ExperienceProactiveInjector } from "../../../backend/src/experience/proactive-injector";
import { ExperienceService } from "../../../backend/src/experience/service";
import { withExperienceStore } from "../../../backend/src/experience/storage";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";
import type { ClonedExperienceStoreHandle } from "./db-clone.ts";

const REVISION_COUNT_BUDGET_MS = 50;
const COLD_SESSION_START_BUDGET_MS = 250;
const LEARNING_STATUS_BUDGET_MS = 150;
const EVENT_LOOP_MAX_BUDGET_MS = 250;

export async function runColdStorePerfCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const startedAt = new Date().toISOString();
  const repoDir = path.dirname(clone.clonedDbPath);

  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  const service = new ExperienceService(clone.storage);
  const injector = new ExperienceProactiveInjector(service);
  const learning = new ExperienceLearningRuntime(
    clone.storage,
    service,
    null,
    false,
    "stable",
    () => {},
  );

  try {
    // 1. Direct indexed revision-count timing on the real cloned production DB.
    const tRev0 = performance.now();
    const revisionCounts = withExperienceStore(repoDir, (store) =>
      store.countRevisionsByRecordId(),
    );
    const revisionCountMs = Math.round((performance.now() - tRev0) * 100) / 100;

    // 2. Un-warmed cold SessionStart hot-index resolution (exercises loadSearchSnapshot + corpus build).
    const tCold0 = performance.now();
    const coldInjection = await injector.resolve(
      {
        terminalSessionId: `eval-cold-perf-${ctx.runId}`,
        agent: "codex",
        hookEvent: "SessionStart",
      },
      ctx.repoRoot,
    );
    const coldSessionStartMs =
      Math.round((performance.now() - tCold0) * 100) / 100;

    // 3. Real ExperienceLearningRuntime.status() on cloned repo DB + cloned _queue DB.
    const tStatus0 = performance.now();
    const status = await learning.status(ctx.repoRoot);
    const learningStatusMs =
      Math.round((performance.now() - tStatus0) * 100) / 100;

    const eventLoopMaxMs =
      Math.round((Math.max(0, histogram.max) / 1e6) * 100) / 100;

    const revisionOk = revisionCountMs <= REVISION_COUNT_BUDGET_MS;
    const coldStartOk = coldSessionStartMs <= COLD_SESSION_START_BUDGET_MS;
    const statusOk = learningStatusMs <= LEARNING_STATUS_BUDGET_MS;
    const loopOk = eventLoopMaxMs <= EVENT_LOOP_MAX_BUDGET_MS;
    const queueClonedOk =
      clone.clonedQueueDbPath !== null && clone.queueJobCount > 0;
    const boundsOk =
      status.jobs.length <= 50 &&
      status.candidates.length <= 50 &&
      (status.candidateTotal ?? 0) >= status.candidates.length;

    const postChecks: EvalPostCheckResult[] = [
      {
        kind: "custom",
        passed: revisionOk,
        detail: `countRevisionsByRecordId=${revisionCountMs}ms across ${revisionCounts.size} records (budget <= ${REVISION_COUNT_BUDGET_MS}ms)`,
      },
      {
        kind: "custom",
        passed: coldStartOk,
        detail: `cold SessionStart=${coldSessionStartMs}ms on ${clone.recordCount} real prod records (budget <= ${COLD_SESSION_START_BUDGET_MS}ms)`,
      },
      {
        kind: "custom",
        passed: statusOk && boundsOk && queueClonedOk,
        detail: `learning.status=${learningStatusMs}ms (budget <= ${LEARNING_STATUS_BUDGET_MS}ms; candidateTotal=${status.candidateTotal}, returnedCandidates=${status.candidates.length}, queueJobs=${clone.queueJobCount}, returnedJobs=${status.jobs.length})`,
      },
      {
        kind: "custom",
        passed: loopOk,
        detail: `main-thread eventLoopMax=${eventLoopMaxMs}ms (budget <= ${EVENT_LOOP_MAX_BUDGET_MS}ms)`,
      },
    ];

    const hardCheckPassed =
      revisionOk && coldStartOk && statusOk && boundsOk && queueClonedOk && loopOk;

    return [
      {
        runId: ctx.runId,
        suite: "experience-memory",
        caseId: evalCase.id,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: false,
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        arm: "replay_cold_perf",
        executionKind: "snapshot_replay",
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: hardCheckPassed,
        hardCheckPassed,
        rubricPassed: true,
        vetoTriggered: false,
        vetoViolations: [],
        postChecks,
        rubricResults: [],
        candidateOutput: JSON.stringify({
          revisionCountMs,
          revisionRecordCount: revisionCounts.size,
          coldSessionStartMs,
          hotIndexInjected: Boolean(coldInjection?.formattedBlock),
          learningStatusMs,
          candidateTotal: status.candidateTotal,
          returnedCandidates: status.candidates.length,
          queueJobCount: clone.queueJobCount,
          returnedJobs: status.jobs.length,
          eventLoopMaxMs,
        }),
        inputSummary: `Cold perf on cloned prod DB (${Math.round(clone.prodMetaBefore.sizeBytes / 1024 / 1024)}MB repo + ${Math.round((clone.queueProdMetaBefore?.sizeBytes ?? 0) / 1024 / 1024)}MB queue)`,
        metrics: {
          latencyMs: coldSessionStartMs,
          hookLatencyMs: coldSessionStartMs,
          injectedCount: coldInjection?.items.length ?? 0,
          extra: {
            revisionCountMs,
            coldSessionStartMs,
            learningStatusMs,
            eventLoopMaxMs,
            prodRecordCount: clone.recordCount,
            prodCandidateTotal: status.candidateTotal ?? 0,
            prodQueueJobCount: clone.queueJobCount,
          },
        },
      },
    ];
  } finally {
    histogram.disable();
    await learning.dispose();
  }
}
