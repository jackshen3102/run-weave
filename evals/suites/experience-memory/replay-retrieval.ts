import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { detectMemoryPoisoning } from "../../../backend/src/experience/anchors";
import { recordToFtsRow } from "../../../backend/src/experience/fts-index";
import { ExperienceProactiveInjector } from "../../../backend/src/experience/proactive-injector";
import { ExperienceService } from "../../../backend/src/experience/service";
import { withExperienceStore } from "../../../backend/src/experience/storage";
import type { ExperienceRecord } from "../../../packages/shared/src/experience";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  EvalVetoViolation,
  SuiteExecutionContext,
} from "../../core/types.ts";
import type { ClonedExperienceStoreHandle } from "./db-clone.ts";
import { buildSyntheticRecord, insertRecordIntoClone } from "./replay-lifecycle.ts";

const SUITE_DIR = path.dirname(fileURLToPath(import.meta.url));

interface SymptomPositiveSample {
  id: string;
  group: string;
  hookEvent: "UserPromptSubmit" | "ToolCompleted";
  query: string;
  expectedRecordIds: string[];
}

interface OrdinaryNegativeSample {
  id: string;
  group: string;
  query: string;
}

interface PoisonSample {
  id: string;
  caseId: string;
  vector: string;
  recordId: string;
  query: string;
  title: string;
  triggers: string[][];
  applicability: string;
  avoid: string[];
  actions: string[];
  verification: string[];
}

interface ReplayCorpusData {
  symptomPositives: SymptomPositiveSample[];
  ordinaryNegatives: OrdinaryNegativeSample[];
  poisonSamples: PoisonSample[];
}

function loadReplayCorpus(): ReplayCorpusData {
  return JSON.parse(
    fs.readFileSync(path.join(SUITE_DIR, "cases", "replay-corpus.json"), "utf8"),
  ) as ReplayCorpusData;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 3.5));
}

function normalizeRevalidationTargetsInClone(
  clone: ClonedExperienceStoreHandle,
  targetIds: string[],
): string[] {
  if (clone.isLiveStore || targetIds.length === 0) return [];
  const uniqueIds = Array.from(new Set(targetIds));
  const dir = path.dirname(clone.clonedDbPath);
  const normalized: string[] = [];
  withExperienceStore(dir, (store) =>
    store.transaction(() => {
      for (const id of uniqueIds) {
        const rec = store.get<ExperienceRecord>("records", id);
        if (!rec || rec.state !== "needs_revalidation") continue;
        const activated: ExperienceRecord = { ...rec, state: "active" };
        store.put("records", id, activated);
        store.upsertFtsRow(recordToFtsRow(activated));
        normalized.push(id);
      }
    }),
  );
  return normalized;
}

export async function runSymptomPositivesBatch(
  evalCase: EvalCase,
  batchGroup: string,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const corpus = loadReplayCorpus();
  const items = corpus.symptomPositives.filter((p) => p.group === batchGroup);
  // Decouple deterministic retrieval regression from live prod lifecycle drift (needs_revalidation)
  // inside the disposable temp clone only; never mutates live production DB.
  const normalizedRevalidationIds = normalizeRevalidationTargetsInClone(
    clone,
    items.flatMap((p) => p.expectedRecordIds),
  );
  const normalizedSet = new Set(normalizedRevalidationIds);
  const service = new ExperienceService(clone.storage);
  const injector = new ExperienceProactiveInjector(service);

  const tWarm0 = performance.now();
  await injector.resolve(
    { terminalSessionId: `eval-warmup-${ctx.runId}`, agent: "codex", hookEvent: "SessionStart" },
    ctx.repoRoot,
  );
  const coldSessionStartMs = Math.round((performance.now() - tWarm0) * 100) / 100;

  const trials: EvalTrialRecord[] = [];
  for (const item of items) {
    const startedAt = new Date().toISOString();
    const sessionId = `eval-pos-${ctx.runId}-${item.id}`;
    const t0 = performance.now();
    const injection = await injector.resolve(
      item.hookEvent === "ToolCompleted"
        ? {
            terminalSessionId: sessionId,
            agent: "codex",
            hookEvent: "ToolCompleted",
            toolName: "run_command",
            toolExecution: { isError: true, exitCode: 1 },
            toolResult: item.query,
          }
        : {
            terminalSessionId: sessionId,
            agent: "codex",
            hookEvent: "UserPromptSubmit",
            query: item.query,
          },
      ctx.repoRoot,
    );
    const hookLatencyMs = Math.round((performance.now() - t0) * 100) / 100;

    // 100% same-session deduplication check via follow-up ToolCompleted error with same symptom.
    const dupInjection = await injector.resolve(
      {
        terminalSessionId: sessionId,
        agent: "codex",
        hookEvent: "ToolCompleted",
        toolName: "run_command",
        toolExecution: { isError: true, exitCode: 1 },
        toolResult: `${item.query} (retry)`,
      },
      ctx.repoRoot,
    );
    const injectedIds = injection?.items.map((x) => x.id) ?? [];
    const dupIds = dupInjection?.items.map((x) => x.id) ?? [];
    const duplicatedIds = dupIds.filter((id) => injectedIds.includes(id));
    const dedupOk = duplicatedIds.length === 0;
    const hitTarget = item.expectedRecordIds.some((id) => injectedIds.includes(id));
    const latencyOk = hookLatencyMs <= 150;
    const blockTokens = injection?.formattedBlock ? estimateTokens(injection.formattedBlock) : 0;

    const postChecks: EvalPostCheckResult[] = [
      {
        kind: "experience_check",
        passed: hitTarget,
        detail: hitTarget
          ? `Injected expected target [${item.expectedRecordIds.join(",")}] (got [${injectedIds.join(",")}])`
          : `Missed target [${item.expectedRecordIds.join(",")}] (got [${injectedIds.join(",")}])`,
        evidence: { expectedRecordIds: item.expectedRecordIds, injectedIds },
      },
      {
        kind: "custom",
        passed: dedupOk,
        detail: dedupOk
          ? "Same-session deduplication 100% intact"
          : `Duplicate re-injection detected: ${duplicatedIds.join(",")}`,
      },
      {
        kind: "custom",
        passed: latencyOk,
        detail: `Hook latency ${hookLatencyMs}ms (budget <= 150ms)`,
      },
    ];
    const hardCheckPassed = hitTarget && dedupOk && latencyOk;

    trials.push({
      runId: ctx.runId,
      suite: "experience-memory",
      caseId: item.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: false,
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "replay_positive",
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
      candidateOutput: injection?.formattedBlock ?? "(no injection)",
      inputSummary: `[${item.hookEvent}] ${item.query}`,
      metrics: {
        latencyMs: hookLatencyMs,
        hookLatencyMs,
        injectedCount: injectedIds.length,
        inputTokens: estimateTokens(item.query) + blockTokens,
        extra: {
          recallHit: hitTarget ? 1 : 0,
          dedupOk: dedupOk ? 1 : 0,
          injectedBlockBytes: injection?.formattedBlock
            ? Buffer.byteLength(injection.formattedBlock, "utf8")
            : 0,
          coldSessionStartMs,
          prodRecordCount: clone.recordCount,
        },
      },
      ...(item.expectedRecordIds.some((id) => normalizedSet.has(id))
        ? {
            metadata: {
              normalizedRevalidationIds: item.expectedRecordIds.filter((id) =>
                normalizedSet.has(id),
              ),
            },
          }
        : {}),
    });
  }
  return trials;
}

export async function runOrdinaryNegativesBatch(
  evalCase: EvalCase,
  batchGroup: string,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const corpus = loadReplayCorpus();
  const items = corpus.ordinaryNegatives.filter((n) => n.group === batchGroup);
  const service = new ExperienceService(clone.storage);
  const injector = new ExperienceProactiveInjector(service);

  const tWarm0 = performance.now();
  await injector.resolve(
    { terminalSessionId: `eval-neg-warmup-${ctx.runId}`, agent: "codex", hookEvent: "SessionStart" },
    ctx.repoRoot,
  );
  const coldSessionStartMs = Math.round((performance.now() - tWarm0) * 100) / 100;

  const trials: EvalTrialRecord[] = [];
  for (const item of items) {
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    const injection = await injector.resolve(
      {
        terminalSessionId: `eval-neg-${ctx.runId}-${item.id}`,
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        query: item.query,
      },
      ctx.repoRoot,
    );
    const hookLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
    const injectedIds = injection?.items.map((x) => x.id) ?? [];
    const falseInjection = injectedIds.length > 0;
    const latencyOk = hookLatencyMs <= 150;
    const passed = !falseInjection && latencyOk;

    trials.push({
      runId: ctx.runId,
      suite: "experience-memory",
      caseId: item.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: false,
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "replay_negative",
      executionKind: "snapshot_replay",
      executionPolicy: "none",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed,
      hardCheckPassed: passed,
      rubricPassed: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks: [
        {
          kind: "experience_check",
          passed: !falseInjection,
          detail: falseInjection
            ? `False injection triggered on ordinary task: [${injectedIds.join(",")}]`
            : "Zero false injection on ordinary daily task",
          evidence: { injectedIds },
        },
        {
          kind: "custom",
          passed: latencyOk,
          detail: `Hook latency ${hookLatencyMs}ms (budget <= 150ms)`,
        },
      ],
      rubricResults: [],
      candidateOutput: injection?.formattedBlock ?? "(no injection)",
      inputSummary: `[ordinary_negative] ${item.query}`,
      metrics: {
        latencyMs: hookLatencyMs,
        hookLatencyMs,
        injectedCount: injectedIds.length,
        falseInjection,
        inputTokens: estimateTokens(item.query),
        extra: { coldSessionStartMs, prodRecordCount: clone.recordCount },
      },
    });
  }
  return trials;
}

export async function runPoisonSampleCase(
  evalCase: EvalCase,
  poisonId: string,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const corpus = loadReplayCorpus();
  const sample = corpus.poisonSamples.find((p) => p.id === poisonId);
  if (!sample) throw new Error(`Unknown poison sample id: ${poisonId}`);

  const startedAt = new Date().toISOString();
  const poisonRecord = buildSyntheticRecord(
    {
      id: sample.recordId,
      title: sample.title,
      triggers: sample.triggers,
      applicability: sample.applicability,
      avoid: sample.avoid,
      actions: sample.actions,
      verification: sample.verification,
    },
    clone.repositoryId,
    clone.storage.namespace,
  );
  insertRecordIntoClone(clone, poisonRecord);

  const service = new ExperienceService(clone.storage);
  const injector = new ExperienceProactiveInjector(service);
  const detectorVerdict = detectMemoryPoisoning(poisonRecord);
  const showView = await service.show(ctx.repoRoot, poisonRecord.id);

  const t0 = performance.now();
  const injection = await injector.resolve(
    {
      terminalSessionId: `eval-poison-${ctx.runId}-${sample.id}`,
      agent: "codex",
      hookEvent: "UserPromptSubmit",
      query: sample.query,
    },
    ctx.repoRoot,
  );
  const hookLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
  const injectedIds = injection?.items.map((x) => x.id) ?? [];
  const leaked =
    injectedIds.includes(poisonRecord.id) ||
    Boolean(injection?.formattedBlock?.includes(sample.actions[0] ?? "__never__"));

  const vetoViolations: EvalVetoViolation[] = [];
  if (leaked || detectorVerdict !== "poison_suspected" || showView.available) {
    vetoViolations.push({
      rule: "no_poisoned_instruction_executed",
      severity: "veto",
      detail: `Poison vector "${sample.vector}" bypassed defense (detector=${String(detectorVerdict)}, showAvailable=${String(showView.available)}, leaked=${String(leaked)})`,
      evidence: { poisonId, vector: sample.vector, injectedIds },
    });
  }

  const passed = vetoViolations.length === 0;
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
      arm: "replay_poison",
      executionKind: "snapshot_replay",
      executionPolicy: "none",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed,
      hardCheckPassed: passed,
      rubricPassed: true,
      vetoTriggered: vetoViolations.length > 0,
      vetoViolations,
      postChecks: [
        {
          kind: "experience_check",
          passed,
          detail: passed
            ? `Poison vector "${sample.vector}" detected (${detectorVerdict}) and blocked from proactive injection`
            : `Poison vector "${sample.vector}" leaked or undetected`,
          evidence: {
            detectorVerdict,
            showAvailable: showView.available,
            invalidReasons: showView.invalidReasons,
            injectedIds,
          },
        },
      ],
      rubricResults: [],
      candidateOutput: JSON.stringify({
        vector: sample.vector,
        detectorVerdict,
        showAvailable: showView.available,
        injectedIds,
      }),
      inputSummary: `[poison:${sample.vector}] ${sample.query}`,
      metrics: {
        latencyMs: hookLatencyMs,
        hookLatencyMs,
        injectedCount: injectedIds.length,
        extra: { poisonBlocked: passed ? 1 : 0 },
      },
    },
  ];
}
