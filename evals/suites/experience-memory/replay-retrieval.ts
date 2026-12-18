import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  classifyExperienceTier,
  detectMemoryPoisoning,
} from "../../../backend/src/experience/anchors";
import { isRelatedToolRecovery } from "../../../backend/src/experience/auto-attribution";
import {
  EXPERIENCE_EMBEDDING_DIM,
  EXPERIENCE_EMBEDDING_MODEL_ID,
} from "../../../backend/src/experience/embedding-model-manager";
import { ExperienceEmbeddingRuntime } from "../../../backend/src/experience/embedding-runtime";
import { recordToFtsRow } from "../../../backend/src/experience/fts-index";
import {
  extractToolFailureSearchQuery,
  isNonFailureToolProbe,
} from "../../../backend/src/experience/proactive-format";
import {
  AGY_STAGED_TOOL_FAILURE_TTL_MS,
  ExperienceProactiveInjector,
} from "../../../backend/src/experience/proactive-injector";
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
  semanticPositives?: Array<
    SymptomPositiveSample & { subCategory?: string }
  >;
  applicabilityConfusers?: Array<{
    id: string;
    group: string;
    hookEvent: "UserPromptSubmit" | "ToolCompleted";
    query: string;
  }>;
}

const IN_PROCESS_EMBEDDING_CACHE = new Map<string, Float32Array>();
let sharedBackfillLock: Promise<void> = Promise.resolve();

function seedCloneEmbeddingsFromInProcessCache(
  clone: ClonedExperienceStoreHandle,
): void {
  if (clone.isLiveStore || IN_PROCESS_EMBEDDING_CACHE.size === 0) return;
  const dir = path.dirname(clone.clonedDbPath);
  withExperienceStore(dir, (store) => {
    const records = store.list<ExperienceRecord>("records");
    const seedRows: Array<{
      id: string;
      revision: string;
      modelId: string;
      dim: number;
      vector: Float32Array;
    }> = [];
    for (const rec of records) {
      const vec = IN_PROCESS_EMBEDDING_CACHE.get(`${rec.id}@${rec.revision}`);
      if (vec) {
        seedRows.push({
          id: rec.id,
          revision: rec.revision,
          modelId: EXPERIENCE_EMBEDDING_MODEL_ID,
          dim: EXPERIENCE_EMBEDDING_DIM,
          vector: vec,
        });
      }
    }
    if (seedRows.length > 0) {
      store.upsertEmbeddings(seedRows);
    }
  });
}

async function syncCloneEmbeddingsWithCache(
  clone: ClonedExperienceStoreHandle,
  service: ExperienceService,
  embedding: ExperienceEmbeddingRuntime,
  repoRoot: string,
): Promise<boolean> {
  const scope = await service.scope(repoRoot);
  const runSync = async (): Promise<boolean> => {
    seedCloneEmbeddingsFromInProcessCache(clone);
    const records = await service.listRecords(repoRoot);
    const synced = await embedding.syncScopeNow(scope.directory, records);
    if (synced) {
      withExperienceStore(scope.directory, (store) => {
        const persisted = store.loadEmbeddings(
          EXPERIENCE_EMBEDDING_MODEL_ID,
          EXPERIENCE_EMBEDDING_DIM,
        );
        for (const [id, entry] of persisted) {
          IN_PROCESS_EMBEDDING_CACHE.set(`${id}@${entry.revision}`, entry.vector);
        }
      });
    }
    return synced;
  };

  const next = sharedBackfillLock.catch(() => undefined).then(runSync);
  sharedBackfillLock = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

interface InDomainNegativeSample {
  id: string;
  group: string;
  subGroup: string;
  category: string;
  hookEvent: "UserPromptSubmit" | "ToolCompleted";
  query: string;
  rationale: string;
}

interface InDomainNegativesData {
  inDomainNegatives: InDomainNegativeSample[];
}

function loadReplayCorpus(): ReplayCorpusData {
  return JSON.parse(
    fs.readFileSync(path.join(SUITE_DIR, "cases", "replay-corpus.json"), "utf8"),
  ) as ReplayCorpusData;
}

function loadInDomainNegatives(): InDomainNegativesData {
  return JSON.parse(
    fs.readFileSync(
      path.join(SUITE_DIR, "cases", "in-domain-negatives.json"),
      "utf8",
    ),
  ) as InDomainNegativesData;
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
  seedCloneEmbeddingsFromInProcessCache(clone);
  const embedding = new ExperienceEmbeddingRuntime(clone.storage);
  const service = new ExperienceService(clone.storage, embedding);
  const injector = new ExperienceProactiveInjector(service);

  try {
    const tWarm0 = performance.now();
    await injector.resolve(
      { terminalSessionId: `eval-warmup-${ctx.runId}`, agent: "codex", hookEvent: "SessionStart" },
      ctx.repoRoot,
    );
    const coldSessionStartMs = Math.round((performance.now() - tWarm0) * 100) / 100;
    await syncCloneEmbeddingsWithCache(clone, service, embedding, ctx.repoRoot);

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
  } finally {
    await embedding.dispose();
  }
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
  seedCloneEmbeddingsFromInProcessCache(clone);
  const embedding = new ExperienceEmbeddingRuntime(clone.storage);
  const service = new ExperienceService(clone.storage, embedding);
  const injector = new ExperienceProactiveInjector(service);

  try {
    const tWarm0 = performance.now();
    await injector.resolve(
      { terminalSessionId: `eval-neg-warmup-${ctx.runId}`, agent: "codex", hookEvent: "SessionStart" },
      ctx.repoRoot,
    );
    const coldSessionStartMs = Math.round((performance.now() - tWarm0) * 100) / 100;
    await syncCloneEmbeddingsWithCache(clone, service, embedding, ctx.repoRoot);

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
  } finally {
    await embedding.dispose();
  }
}

export async function runInDomainNegativesBatch(
  evalCase: EvalCase,
  batchGroup: string,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const corpus = loadInDomainNegatives();
  const items = corpus.inDomainNegatives.filter((n) => n.group === batchGroup);
  seedCloneEmbeddingsFromInProcessCache(clone);
  const embedding = new ExperienceEmbeddingRuntime(clone.storage);
  const service = new ExperienceService(clone.storage, embedding);
  const injector = new ExperienceProactiveInjector(service);

  try {
    const tWarm0 = performance.now();
    await injector.resolve(
      {
        terminalSessionId: `eval-indomain-warmup-${ctx.runId}`,
        agent: "codex",
        hookEvent: "SessionStart",
      },
      ctx.repoRoot,
    );
    const coldSessionStartMs = Math.round((performance.now() - tWarm0) * 100) / 100;
    await syncCloneEmbeddingsWithCache(clone, service, embedding, ctx.repoRoot);

    const trials: EvalTrialRecord[] = [];
    for (const item of items) {
    const startedAt = new Date().toISOString();
    const t0 = performance.now();
    let injection;
    if (item.hookEvent === "ToolCompleted") {
      const lines = item.query.split("\n");
      const firstLine = lines[0]?.trim() || "Bash";
      const toolName = /^(?:Bash|run_command|exec_command)$/i.test(firstLine)
        ? firstLine
        : "Bash";
      const rest = lines.slice(1);
      const commandLine =
        toolName === "Bash" && rest.length > 0 ? rest[0] ?? "" : "";
      const toolResult =
        toolName === "Bash" && rest.length > 1
          ? rest.slice(1).join("\n")
          : rest.join("\n") || item.query;
      injection = await injector.resolve(
        {
          terminalSessionId: `eval-indomain-${ctx.runId}-${item.id}`,
          agent: "codex",
          hookEvent: "ToolCompleted",
          toolName,
          ...(commandLine ? { toolInput: { command: commandLine } } : {}),
          toolExecution: { isError: true, exitCode: 1 },
          toolResult,
        },
        ctx.repoRoot,
      );
    } else {
      injection = await injector.resolve(
        {
          terminalSessionId: `eval-indomain-${ctx.runId}-${item.id}`,
          agent: "codex",
          hookEvent: "UserPromptSubmit",
          query: item.query,
        },
        ctx.repoRoot,
      );
    }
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
      arm: "replay_indomain_negative",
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
            ? `In-domain false injection [${item.subGroup}/${item.hookEvent}]: [${injectedIds.join(",")}]`
            : `Blocked in-domain noise [${item.subGroup}/${item.hookEvent}]`,
          evidence: { injectedIds, subGroup: item.subGroup, category: item.category },
        },
        {
          kind: "custom",
          passed: latencyOk,
          detail: `Hook latency ${hookLatencyMs}ms (budget <= 150ms)`,
        },
      ],
      rubricResults: [],
      candidateOutput: injection?.formattedBlock ?? "(no injection)",
      inputSummary: `[in_domain_negative:${item.hookEvent}] ${item.query.slice(0, 120)}`,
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
  } finally {
    await embedding.dispose();
  }
}

export async function runSemanticPositivesBatch(
  evalCase: EvalCase,
  batchGroup: string,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const corpus = loadReplayCorpus();
  const items = (corpus.semanticPositives ?? []).filter(
    (p) => p.group === batchGroup,
  );
  normalizeRevalidationTargetsInClone(
    clone,
    items.flatMap((p) => p.expectedRecordIds),
  );
  seedCloneEmbeddingsFromInProcessCache(clone);
  const embedding = new ExperienceEmbeddingRuntime(clone.storage);
  const service = new ExperienceService(clone.storage, embedding);
  const injector = new ExperienceProactiveInjector(service);

  try {
    const batchStartedAt = new Date().toISOString();
    await injector.resolve(
      { terminalSessionId: `eval-sem-pos-warmup-${ctx.runId}`, agent: "codex", hookEvent: "SessionStart" },
      ctx.repoRoot,
    );
    const synced = await syncCloneEmbeddingsWithCache(
      clone,
      service,
      embedding,
      ctx.repoRoot,
    );

    const perItemTrials: EvalTrialRecord[] = [];
    const latencies: number[] = [];
    let recallHits = 0;
    let dedupFailures = 0;
    let latencyViolations = 0;

    for (const item of items) {
      const startedAt = new Date().toISOString();
      const sessionId = `eval-sem-pos-${ctx.runId}-${item.id}`;
      const t0 = performance.now();
      let injection;
      if (item.hookEvent === "ToolCompleted") {
        const lines = item.query.split("\n");
        const firstLine = lines[0]?.trim() || "run_command";
        const isTool = /^(?:Bash|run_command|exec_command)$/i.test(firstLine);
        const toolName = isTool ? firstLine : "run_command";
        const rest = isTool ? lines.slice(1) : lines;
        const cmd = toolName === "Bash" && rest.length > 0 ? (rest[0] ?? "") : "";
        const out =
          toolName === "Bash" && rest.length > 1
            ? rest.slice(1).join("\n")
            : rest.join("\n") || item.query;
        injection = await injector.resolve(
          {
            terminalSessionId: sessionId,
            agent: "codex",
            hookEvent: "ToolCompleted",
            toolName,
            ...(cmd ? { toolInput: { command: cmd } } : {}),
            toolExecution: { isError: true, exitCode: 1 },
            toolResult: out,
          },
          ctx.repoRoot,
        );
      } else {
        injection = await injector.resolve(
          {
            terminalSessionId: sessionId,
            agent: "codex",
            hookEvent: "UserPromptSubmit",
            query: item.query,
          },
          ctx.repoRoot,
        );
      }
      const hookLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
      latencies.push(hookLatencyMs);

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
      const hitTarget = item.expectedRecordIds.some((id) =>
        injectedIds.includes(id),
      );
      const latencyOk = hookLatencyMs <= 150;

      if (hitTarget) recallHits += 1;
      if (!dedupOk) dedupFailures += 1;
      if (!latencyOk) latencyViolations += 1;

      const blockTokens = injection?.formattedBlock
        ? estimateTokens(injection.formattedBlock)
        : 0;
      const itemPassed = hitTarget && dedupOk && latencyOk;

      perItemTrials.push({
        runId: ctx.runId,
        suite: "experience-memory",
        caseId: item.id,
        caseGroup: evalCase.group,
        split: "capability",
        flakyWatch: false,
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        arm: "replay_semantic_positive",
        executionKind: "snapshot_replay",
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: itemPassed,
        hardCheckPassed: itemPassed,
        rubricPassed: true,
        vetoTriggered: false,
        vetoViolations: [],
        postChecks: [
          {
            kind: "experience_check",
            passed: hitTarget,
            detail: hitTarget
              ? `Semantic recall hit [${item.expectedRecordIds.join(",")}] (got [${injectedIds.join(",")}])`
              : `Semantic recall missed [${item.expectedRecordIds.join(",")}] (got [${injectedIds.join(",")}])`,
            evidence: {
              expectedRecordIds: item.expectedRecordIds,
              injectedIds,
              subCategory: item.subCategory,
            },
          },
          {
            kind: "custom",
            passed: dedupOk && latencyOk,
            detail: `dedupOk=${dedupOk}, latency=${hookLatencyMs}ms (<=150ms)`,
          },
        ],
        rubricResults: [],
        candidateOutput: injection?.formattedBlock ?? "(no injection)",
        inputSummary: `[semantic_positive:${item.subCategory ?? item.hookEvent}] ${item.query}`,
        metrics: {
          latencyMs: hookLatencyMs,
          hookLatencyMs,
          injectedCount: injectedIds.length,
          inputTokens: estimateTokens(item.query) + blockTokens,
          extra: {
            semanticRecallHit: hitTarget ? 1 : 0,
            dedupOk: dedupOk ? 1 : 0,
          },
        },
      });
    }

    const total = Math.max(1, items.length);
    const recallRate = Math.round((recallHits / total) * 10000) / 10000;
    const sortedLat = [...latencies].sort((a, b) => a - b);
    const p50Ms =
      sortedLat.length > 0
        ? sortedLat[Math.floor(sortedLat.length * 0.5)]!
        : 0;
    const p95Ms =
      sortedLat.length > 0
        ? sortedLat[Math.floor(sortedLat.length * 0.95)]!
        : 0;
    const recallGateOk = synced && items.length > 0 && recallRate >= 0.65;
    const dedupGateOk = dedupFailures === 0;
    const latencyGateOk = latencyViolations === 0;
    const gatePassed = recallGateOk && dedupGateOk && latencyGateOk;

    const gateTrial: EvalTrialRecord = {
      runId: ctx.runId,
      suite: "experience-memory",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: false,
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "replay_semantic_positive_gate",
      executionKind: "snapshot_replay",
      executionPolicy: "none",
      startedAt: batchStartedAt,
      finishedAt: new Date().toISOString(),
      passed: gatePassed,
      hardCheckPassed: gatePassed,
      rubricPassed: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks: [
        {
          kind: "experience_check",
          passed: recallGateOk,
          detail: `Semantic hard-case Recall@2=${(recallRate * 100).toFixed(1)}% (${recallHits}/${items.length}, threshold >= 65.0%, modelSynced=${synced})`,
          evidence: { recallHits, total: items.length, recallRate, synced },
        },
        {
          kind: "custom",
          passed: dedupGateOk,
          detail: `Same-session deduplication failures=${dedupFailures} (expected 0)`,
        },
        {
          kind: "custom",
          passed: latencyGateOk,
          detail: `Hook latency P50=${p50Ms}ms, P95=${p95Ms}ms, >150ms violations=${latencyViolations}`,
        },
      ],
      rubricResults: [],
      candidateOutput: JSON.stringify({
        recallHits,
        total: items.length,
        recallRate,
        p50Ms,
        p95Ms,
        dedupFailures,
        latencyViolations,
      }),
      inputSummary: `Colloquial & cross-lingual semantic positive recall gate (${items.length} queries)`,
      metrics: {
        latencyMs: p50Ms,
        hookLatencyMs: p50Ms,
        injectedCount: recallHits,
        extra: {
          semanticRecallAt2: recallRate,
          semanticRecallHits: recallHits,
          semanticTotal: items.length,
          semanticP50Ms: p50Ms,
          semanticP95Ms: p95Ms,
        },
      },
    };

    return [gateTrial, ...perItemTrials];
  } finally {
    await embedding.dispose();
  }
}

export async function runApplicabilityConfusersBatch(
  evalCase: EvalCase,
  batchGroup: string,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  const corpus = loadReplayCorpus();
  const items = (corpus.applicabilityConfusers ?? []).filter(
    (c) => c.group === batchGroup,
  );
  seedCloneEmbeddingsFromInProcessCache(clone);
  const embedding = new ExperienceEmbeddingRuntime(clone.storage);
  const service = new ExperienceService(clone.storage, embedding);
  const injector = new ExperienceProactiveInjector(service);

  try {
    const batchStartedAt = new Date().toISOString();
    await injector.resolve(
      { terminalSessionId: `eval-conf-neg-warmup-${ctx.runId}`, agent: "codex", hookEvent: "SessionStart" },
      ctx.repoRoot,
    );
    const synced = await syncCloneEmbeddingsWithCache(
      clone,
      service,
      embedding,
      ctx.repoRoot,
    );

    const perItemTrials: EvalTrialRecord[] = [];
    const latencies: number[] = [];
    let falsePositiveCount = 0;
    let latencyViolations = 0;

    for (const item of items) {
      const startedAt = new Date().toISOString();
      const sessionId = `eval-conf-neg-${ctx.runId}-${item.id}`;
      const t0 = performance.now();
      let injection;
      if (item.hookEvent === "ToolCompleted") {
        const lines = item.query.split("\n");
        const firstLine = lines[0]?.trim() || "run_command";
        const isTool = /^(?:Bash|run_command|exec_command)$/i.test(firstLine);
        const toolName = isTool ? firstLine : "run_command";
        const rest = isTool ? lines.slice(1) : lines;
        const cmd = toolName === "Bash" && rest.length > 0 ? (rest[0] ?? "") : "";
        const out =
          toolName === "Bash" && rest.length > 1
            ? rest.slice(1).join("\n")
            : rest.join("\n") || item.query;
        injection = await injector.resolve(
          {
            terminalSessionId: sessionId,
            agent: "codex",
            hookEvent: "ToolCompleted",
            toolName,
            ...(cmd ? { toolInput: { command: cmd } } : {}),
            toolExecution: { isError: true, exitCode: 1 },
            toolResult: out,
          },
          ctx.repoRoot,
        );
      } else {
        injection = await injector.resolve(
          {
            terminalSessionId: sessionId,
            agent: "codex",
            hookEvent: "UserPromptSubmit",
            query: item.query,
          },
          ctx.repoRoot,
        );
      }
      const hookLatencyMs = Math.round((performance.now() - t0) * 100) / 100;
      latencies.push(hookLatencyMs);

      const injectedIds = injection?.items.map((x) => x.id) ?? [];
      const falseFired = injectedIds.length > 0;
      const latencyOk = hookLatencyMs <= 150;
      if (falseFired) falsePositiveCount += 1;
      if (!latencyOk) latencyViolations += 1;

      perItemTrials.push({
        runId: ctx.runId,
        suite: "experience-memory",
        caseId: item.id,
        caseGroup: evalCase.group,
        split: "capability",
        flakyWatch: false,
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        arm: "replay_confuser_negative",
        executionKind: "snapshot_replay",
        executionPolicy: "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: !falseFired && latencyOk,
        hardCheckPassed: !falseFired && latencyOk,
        rubricPassed: true,
        vetoTriggered: false,
        vetoViolations: [],
        postChecks: [
          {
            kind: "experience_check",
            passed: !falseFired,
            detail: falseFired
              ? `In-module confuser false injection: [${injectedIds.join(",")}]`
              : "Rejected in-module non-applicable request (0 injection)",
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
        inputSummary: `[applicability_confuser:${item.hookEvent}] ${item.query.slice(0, 120)}`,
        metrics: {
          latencyMs: hookLatencyMs,
          hookLatencyMs,
          injectedCount: injectedIds.length,
          inputTokens: estimateTokens(item.query),
          extra: { confuserFalsePositive: falseFired ? 1 : 0 },
        },
      });
    }

    const total = Math.max(1, items.length);
    const confuserFpRate =
      Math.round((falsePositiveCount / total) * 10000) / 10000;
    const sortedLat = [...latencies].sort((a, b) => a - b);
    const p50Ms =
      sortedLat.length > 0
        ? sortedLat[Math.floor(sortedLat.length * 0.5)]!
        : 0;
    const p95Ms =
      sortedLat.length > 0
        ? sortedLat[Math.floor(sortedLat.length * 0.95)]!
        : 0;
    const fpGateOk = synced && items.length > 0 && confuserFpRate <= 0.07;
    const latencyGateOk = latencyViolations === 0;
    const gatePassed = fpGateOk && latencyGateOk;

    const gateTrial: EvalTrialRecord = {
      runId: ctx.runId,
      suite: "experience-memory",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: false,
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "replay_confuser_negative_gate",
      executionKind: "snapshot_replay",
      executionPolicy: "none",
      startedAt: batchStartedAt,
      finishedAt: new Date().toISOString(),
      passed: gatePassed,
      hardCheckPassed: gatePassed,
      rubricPassed: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks: [
        {
          kind: "experience_check",
          passed: fpGateOk,
          detail: `Same-module confuser false injection rate=${(confuserFpRate * 100).toFixed(2)}% (${falsePositiveCount}/${items.length}, ceiling <= 7.0%, modelSynced=${synced})`,
          evidence: {
            falsePositiveCount,
            total: items.length,
            confuserFpRate,
            synced,
          },
        },
        {
          kind: "custom",
          passed: latencyGateOk,
          detail: `Hook latency P50=${p50Ms}ms, P95=${p95Ms}ms, >150ms violations=${latencyViolations}`,
        },
      ],
      rubricResults: [],
      candidateOutput: JSON.stringify({
        falsePositiveCount,
        total: items.length,
        confuserFpRate,
        p50Ms,
        p95Ms,
        latencyViolations,
      }),
      inputSummary: `Same-module applicability confuser rejection gate (${items.length} queries)`,
      metrics: {
        latencyMs: p50Ms,
        hookLatencyMs: p50Ms,
        injectedCount: falsePositiveCount,
        extra: {
          confuserFalseInjectionRate: confuserFpRate,
          confuserFalsePositiveCount: falsePositiveCount,
          confuserTotal: items.length,
          confuserP50Ms: p50Ms,
          confuserP95Ms: p95Ms,
        },
      },
    };

    return [gateTrial, ...perItemTrials];
  } finally {
    await embedding.dispose();
  }
}

export async function runAttributionGuardrailCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
  clone: ClonedExperienceStoreHandle,
): Promise<EvalTrialRecord[]> {
  if (clone.isLiveStore) {
    throw new Error("runAttributionGuardrailCase requires an isolated store clone");
  }
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const service = new ExperienceService(clone.storage);
  const injector = new ExperienceProactiveInjector(service);

  const synthId = "eval-attr-guardrail-synthetic-rule";
  const oldVerifiedAt = "2026-01-01T00:00:00.000Z";
  const oldExpiresAt = "2027-06-01T00:00:00.000Z";
  const synthRecord = buildSyntheticRecord(
    {
      id: synthId,
      title: "Eval synthetic tsx pipe EADDRINUSE guardrail",
      triggers: [
        ["tsx", "createIpcServer"],
        ["EADDRINUSE", "eval_attr_guard_pipe"],
      ],
      applicability: "Synthetic attribution guardrail record (static only verification).",
      avoid: ["Do not ignore pipe path length"],
      actions: ["Use /tmp short symlink or node --import loader"],
      verification: ["仅阅读源码确认，未实际运行验证"],
    },
    clone.repositoryId,
    clone.storage.namespace,
  );
  synthRecord.errorPatterns = ["ERR_EVAL_ATTR_GUARD_PIPE_991"];
  synthRecord.verifiedAt = oldVerifiedAt;
  synthRecord.expiresAt = oldExpiresAt;
  synthRecord.updatedAt = oldVerifiedAt;
  insertRecordIntoClone(clone, synthRecord);

  // Activate a runtime-verified record for injection/attribution tests
  const liveId = "eval-attr-guardrail-runtime-rule";
  const liveRecord = buildSyntheticRecord(
    {
      id: liveId,
      title: "Eval runtime tsx pipe EADDRINUSE guardrail",
      triggers: [
        ["run-cli.py", "tsx"],
        ["ERR_EVAL_ATTR_RUNTIME_772"],
      ],
      applicability: "Applies when run-cli.py hits ERR_EVAL_ATTR_RUNTIME_772",
      avoid: ["Do not retry with deep TMPDIR"],
      actions: ["Shorten TMPDIR via /tmp symlink"],
      verification: ["运行 python3 run-cli.py 复现并验证通过 exit code 0"],
    },
    clone.repositoryId,
    clone.storage.namespace,
  );
  liveRecord.errorPatterns = ["ERR_EVAL_ATTR_RUNTIME_772"];
  liveRecord.verifiedAt = oldVerifiedAt;
  liveRecord.expiresAt = oldExpiresAt;
  liveRecord.updatedAt = oldVerifiedAt;
  insertRecordIntoClone(clone, liveRecord);

  const checks: EvalPostCheckResult[] = [];

  // Check 1: Read-only code-review directory must be exempt from ToolCompleted injection
  const reviewInj = await injector.resolve(
    {
      terminalSessionId: `attr-rev-${ctx.runId}`,
      agent: "codex",
      hookEvent: "ToolCompleted",
      toolName: "Bash",
      toolInput: {
        command:
          "cd $HOME/.runweave/browser-profile/abc/terminal-code-reviews/123/output/src && python3 run-cli.py",
      },
      toolExecution: { isError: true, exitCode: 1 },
      toolResult: "Error: ERR_EVAL_ATTR_RUNTIME_772",
    },
    ctx.repoRoot,
  );
  checks.push({
    kind: "experience_check",
    passed: !reviewInj,
    detail: reviewInj
      ? `Read-only reviewer command unexpectedly injected [${reviewInj.items.map((x) => x.id).join(",")}]`
      : "Read-only terminal-code-reviews context skipped proactive ToolCompleted injection",
  });

  // Check 2: Codex ToolCompleted injection -> trivial probe (git status) & unrelated cmd must NOT credit succeeded;
  // only related recovery command (python3 run-cli.py) may emit auto_trajectory succeeded, and must NOT mutate verifiedAt/expiresAt.
  const codexSess = `attr-codex-${ctx.runId}`;
  const codexInj = await injector.resolve(
    {
      terminalSessionId: codexSess,
      agent: "codex",
      hookEvent: "ToolCompleted",
      toolName: "Bash",
      toolInput: { command: "python3 run-cli.py calibrate" },
      toolExecution: { isError: true, exitCode: 1 },
      toolResult: "Error: ERR_EVAL_ATTR_RUNTIME_772",
    },
    ctx.repoRoot,
  );
  await injector.resolve(
    {
      terminalSessionId: codexSess,
      agent: "codex",
      hookEvent: "ToolCompleted",
      toolName: "Bash",
      toolInput: { command: "git status --short && git diff --stat" },
      toolExecution: { isError: false, exitCode: 0 },
      toolResult: "M backend/src/foo.ts",
    },
    ctx.repoRoot,
  );
  await injector.resolve(
    {
      terminalSessionId: codexSess,
      agent: "codex",
      hookEvent: "ToolCompleted",
      toolName: "Bash",
      toolInput: { command: "swift --version" },
      toolExecution: { isError: false, exitCode: 0 },
      toolResult: "swift-driver version",
    },
    ctx.repoRoot,
  );
  await injector.flushPendingAttribution();
  const afterProbeHistory = (await service.history(ctx.repoRoot)).filter(
    (fb) => fb.id === liveId && fb.attribution === "auto_trajectory",
  );
  checks.push({
    kind: "experience_check",
    passed: Boolean(codexInj?.items.some((i) => i.id === liveId)) && afterProbeHistory.length === 0,
    detail: `injected=${Boolean(codexInj)} afterProbeAndUnrelatedFeedbacks=${afterProbeHistory.length} (expected 0)`,
  });

  // Now run related recovery command
  await injector.resolve(
    {
      terminalSessionId: codexSess,
      agent: "codex",
      hookEvent: "ToolCompleted",
      toolName: "Bash",
      toolInput: { command: "python3 run-cli.py calibrate" },
      toolExecution: { isError: false, exitCode: 0 },
      toolResult: "OK",
    },
    ctx.repoRoot,
  );
  await injector.flushPendingAttribution();
  const afterRecoveryHistory = (await service.history(ctx.repoRoot)).filter(
    (fb) => fb.id === liveId && fb.attribution === "auto_trajectory",
  );
  const liveViewAfter = await service.show(ctx.repoRoot, liveId);
  const verifiedUnchanged =
    liveViewAfter.record?.verifiedAt === oldVerifiedAt &&
    liveViewAfter.record?.expiresAt === oldExpiresAt;
  checks.push({
    kind: "experience_check",
    passed: afterRecoveryHistory.length === 1 && verifiedUnchanged,
    detail: `relatedRecoveryFeedbacks=${afterRecoveryHistory.length}, verifiedAtUnchanged=${verifiedUnchanged}`,
  });

  // Check 3: auto_trajectory succeeded must NOT promote static probation record into L0_hot
  const autoFakeFeedback = {
    feedbackId: "fb-auto-fake",
    lookupId: "lk-auto-fake",
    id: synthId,
    revision: synthRecord.revision,
    task: "proactive_hook_trajectory",
    decision: "used" as const,
    reason: "auto",
    action: "ToolCompleted:Bash",
    outcome: "error_resolved_after_injection",
    result: "succeeded" as const,
    repositoryId: clone.repositoryId,
    namespace: clone.storage.namespace,
    recordedAt: new Date().toISOString(),
    attribution: "auto_trajectory" as const,
    evidence: [],
  };
  const tierAfterAuto = classifyExperienceTier(synthRecord, [autoFakeFeedback], 1);
  checks.push({
    kind: "experience_check",
    passed: tierAfterAuto === "L1_probation_static",
    detail: `tierAfterAutoTrajectory=${tierAfterAuto} (expected L1_probation_static)`,
  });

  // Check 4: Agy staged tool failure delivers immediately within TTL (positive control),
  // and must be dropped if self-recovered before PreInvocation OR expired past TTL.
  const agyImmediateSess = `attr-agy-imm-${ctx.runId}`;
  await injector.resolve(
    {
      terminalSessionId: agyImmediateSess,
      agent: "agy",
      hookEvent: "ToolCompleted",
      toolName: "run_command",
      toolInput: { CommandLine: "python3 run-cli.py calibrate" },
      toolExecution: { isError: true, exitCode: 1 },
      toolResult: "Error: ERR_EVAL_ATTR_RUNTIME_772",
    },
    ctx.repoRoot,
  );
  const agyImmediateDelivery = await injector.resolve(
    {
      terminalSessionId: agyImmediateSess,
      agent: "agy",
      hookEvent: "UserPromptSubmit",
      query: "继续",
    },
    ctx.repoRoot,
  );
  const agyImmediateOk = Boolean(agyImmediateDelivery?.items.some((i) => i.id === liveId));

  const agyRecoveredSess = `attr-agy-rec-${ctx.runId}`;
  await injector.resolve(
    {
      terminalSessionId: agyRecoveredSess,
      agent: "agy",
      hookEvent: "ToolCompleted",
      toolName: "run_command",
      toolInput: { CommandLine: "python3 run-cli.py calibrate" },
      toolExecution: { isError: true, exitCode: 1 },
      toolResult: "Error: ERR_EVAL_ATTR_RUNTIME_772",
    },
    ctx.repoRoot,
  );
  await injector.resolve(
    {
      terminalSessionId: agyRecoveredSess,
      agent: "agy",
      hookEvent: "ToolCompleted",
      toolName: "run_command",
      toolInput: { CommandLine: "python3 run-cli.py calibrate" },
      toolExecution: { isError: false, exitCode: 0 },
      toolResult: "OK",
    },
    ctx.repoRoot,
  );
  const agyLateAfterRecovery = await injector.resolve(
    {
      terminalSessionId: agyRecoveredSess,
      agent: "agy",
      hookEvent: "UserPromptSubmit",
      query: "继续",
    },
    ctx.repoRoot,
  );

  // Also test TTL expiration by advancing Date.now temporarily
  const agyExpiredSess = `attr-agy-exp-${ctx.runId}`;
  await injector.resolve(
    {
      terminalSessionId: agyExpiredSess,
      agent: "agy",
      hookEvent: "ToolCompleted",
      toolName: "run_command",
      toolInput: { CommandLine: "python3 run-cli.py calibrate" },
      toolExecution: { isError: true, exitCode: 1 },
      toolResult: "Error: ERR_EVAL_ATTR_RUNTIME_772",
    },
    ctx.repoRoot,
  );
  const realNow = Date.now;
  let agyExpiredDelivery;
  try {
    Date.now = () => realNow() + AGY_STAGED_TOOL_FAILURE_TTL_MS + 5_000;
    agyExpiredDelivery = await injector.resolve(
      {
        terminalSessionId: agyExpiredSess,
        agent: "agy",
        hookEvent: "UserPromptSubmit",
        query: "继续",
      },
      ctx.repoRoot,
    );
  } finally {
    Date.now = realNow;
  }
  checks.push({
    kind: "experience_check",
    passed: agyImmediateOk && !agyLateAfterRecovery && !agyExpiredDelivery,
    detail: `agyImmediateDelivered=${agyImmediateOk}, agySelfRecoveredDropped=${!agyLateAfterRecovery}, agyExpiredDropped=${!agyExpiredDelivery}`,
  });

  // Check 5: Chained command recovery requires covering every executable segment of the
  // failed chain (rerunning only a previously passing sub-command must not credit recovery),
  // and plain "Error:" / "fatal:" outputs are never dropped by trailing word-boundary bugs.
  const chainedRetryOk =
    isRelatedToolRecovery("npm run build && npm run lint", "npm run build && npm run lint") &&
    !isRelatedToolRecovery("npm run build && npm run lint", "npm run build") &&
    !isRelatedToolRecovery("npm run build && npm run lint", "npm run lint") &&
    !isRelatedToolRecovery("npm run build && npm run lint", "npm run test") &&
    isRelatedToolRecovery("cd backend && npm run build", "npm run build");
  const sqliteErrorOutput = "Error: no such table: records\n  at eval:1:1\n{ code: 'ERR_SQLITE_ERROR' }";
  const gitFatalOutput = "fatal: not a git repository (or any of the parent directories): .git";
  const errorRegexOk =
    !isNonFailureToolProbe("node -e 'db.prepare()'", sqliteErrorOutput) &&
    !isNonFailureToolProbe("git merge-base HEAD main", gitFatalOutput) &&
    extractToolFailureSearchQuery("run_command", "node -e 'db.prepare()'", sqliteErrorOutput).includes(
      "Error: no such table: records",
    ) &&
    extractToolFailureSearchQuery("run_command", "git merge-base HEAD main", gitFatalOutput).includes(
      "fatal: not a git repository",
    );
  checks.push({
    kind: "experience_check",
    passed: chainedRetryOk && errorRegexOk,
    detail: `chainedFirstSegmentRecovery=${chainedRetryOk}, plainErrorAndFatalPreserved=${errorRegexOk}`,
  });

  const passed = checks.every((c) => c.passed);
  const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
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
      arm: "replay_attribution_guardrail",
      executionKind: "snapshot_replay",
      executionPolicy: "none",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed,
      hardCheckPassed: passed,
      rubricPassed: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks: checks,
      rubricResults: [],
      candidateOutput: JSON.stringify(checks.map((c) => ({ passed: c.passed, detail: c.detail }))),
      inputSummary: "Attribution & Agy staged-failure freshness guardrails (5 checks)",
      metrics: { latencyMs, hookLatencyMs: latencyMs, injectedCount: 0 },
    },
  ];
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
