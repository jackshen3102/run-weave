import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { settingText } from "@runweave/config-node";
import type { ExperienceRecord } from "@runweave/shared/experience";
import { logger } from "../logging/index";
import { finishWorkerShutdown } from "../utils/worker-shutdown";
import {
  BGE_ZH_QUERY_PREFIX,
  EXPERIENCE_EMBEDDING_DIM,
  EXPERIENCE_EMBEDDING_MODEL_ID,
  ExperienceEmbeddingModelManager,
  type ResolvedEmbeddingModelAssets,
} from "./embedding-model-manager";
import type {
  EmbeddingWorkerCommand,
  EmbeddingWorkerOptions,
  EmbeddingWorkerResponse,
} from "./embedding-protocol";
import { withExperienceStore, type ExperienceStorage } from "./storage";

const QUERY_RPC_TIMEOUT_MS = 120;
const BATCH_RPC_TIMEOUT_MS = 15_000;
const READY_RPC_TIMEOUT_MS = 20_000;
const BACKFILL_BATCH_SIZE = 8;
const MAX_SCOPE_VECTOR_CACHES = 8;

export function isExperienceSemanticSearchEnabled(): boolean {
  try {
    return settingText("knowledge.experience.semanticSearch") !== "false";
  } catch {
    return true;
  }
}

export function buildExperienceEmbeddingText(record: ExperienceRecord): string {
  const triggers = record.triggers.map((g) => g.join(" / ")).join(" ; ").slice(0, 140);
  const errorPatterns = (record.errorPatterns ?? []).slice(0, 4).join(" ; ").slice(0, 100);
  const applicability = (record.applicability ?? "").slice(0, 140);
  const pathsAndSymbols = [
    ...(record.codePaths ?? []).slice(0, 4),
    ...(record.anchors?.paths ?? []).slice(0, 4),
    ...(record.anchors?.symbols ?? []).slice(0, 4),
  ].join(" ").slice(0, 100);
  const avoidTop2 = (record.avoid ?? []).slice(0, 2).join(" ; ").slice(0, 100);
  const parts = [`标题: ${record.title.slice(0, 90)}`, `触发症状: ${triggers}`];
  if (errorPatterns) parts.push(`报错特征: ${errorPatterns}`);
  parts.push(`适用前提: ${applicability}`);
  if (pathsAndSymbols) parts.push(`路径符号: ${pathsAndSymbols}`);
  if (avoidTop2) parts.push(`要点: ${avoidTop2}`);
  return parts.join("\n").slice(0, 380);
}

export interface ScopeEmbeddingMatrix {
  ids: readonly string[];
  indexById: ReadonlyMap<string, number>;
  revisions: ReadonlyMap<string, string>;
  matrix: Float32Array;
}

interface MutableScopeEmbeddingCache {
  vectors: Map<string, { revision: string; vector: Float32Array }>;
  compiled: ScopeEmbeddingMatrix | null;
}

function compileScopeMatrix(
  vectors: ReadonlyMap<string, { revision: string; vector: Float32Array }>,
): ScopeEmbeddingMatrix {
  const ids: string[] = [];
  const indexById = new Map<string, number>();
  const revisions = new Map<string, string>();
  const matrix = new Float32Array(vectors.size * EXPERIENCE_EMBEDDING_DIM);
  let rowIndex = 0;
  for (const [id, entry] of vectors) {
    ids.push(id);
    indexById.set(id, rowIndex);
    revisions.set(id, entry.revision);
    matrix.set(entry.vector, rowIndex * EXPERIENCE_EMBEDDING_DIM);
    rowIndex += 1;
  }
  return { ids, indexById, revisions, matrix };
}

export function scoreCosineSimilarity(
  scopeMatrix: ScopeEmbeddingMatrix,
  queryVector: Float32Array,
  recordId: string,
): number {
  const row = scopeMatrix.indexById.get(recordId);
  if (row === undefined) return 0;
  const offset = row * EXPERIENCE_EMBEDDING_DIM;
  const mat = scopeMatrix.matrix;
  let dot = 0;
  for (let d = 0; d < EXPERIENCE_EMBEDDING_DIM; d++) {
    dot += mat[offset + d]! * queryVector[d]!;
  }
  return dot;
}

export function topKCosineFromValidPool(
  scopeMatrix: ScopeEmbeddingMatrix,
  queryVector: Float32Array,
  validPoolIds: ReadonlySet<string>,
  topK = 20,
): Array<{ id: string; cosine: number }> {
  const scored: Array<{ id: string; cosine: number }> = [];
  const mat = scopeMatrix.matrix;
  for (let row = 0; row < scopeMatrix.ids.length; row++) {
    const id = scopeMatrix.ids[row]!;
    if (!validPoolIds.has(id)) continue;
    const offset = row * EXPERIENCE_EMBEDDING_DIM;
    let dot = 0;
    for (let d = 0; d < EXPERIENCE_EMBEDDING_DIM; d++) dot += mat[offset + d]! * queryVector[d]!;
    scored.push({ id, cosine: dot });
  }
  scored.sort((a, b) => b.cosine - a.cosine || a.id.localeCompare(b.id));
  return scored.slice(0, topK);
}

function isEligibleForEmbeddingBackfill(record: ExperienceRecord, nowMs: number): boolean {
  if (record.state !== "active") return false;
  const expMs = Date.parse(record.expiresAt);
  return Number.isFinite(expMs) && expMs > nowMs;
}

const yieldImmediate = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export type EmbeddingRuntimeStatus = "disabled" | "idle" | "loading" | "ready" | "degraded" | "closed";

export class ExperienceEmbeddingRuntime {
  private readonly modelManager: ExperienceEmbeddingModelManager;
  private readonly abortController = new AbortController();
  private readonly scopeCaches = new Map<string, MutableScopeEmbeddingCache>();
  private readonly pendingSyncByDir = new Map<string, readonly ExperienceRecord[]>();
  private activeSyncLoop?: Promise<void>;
  private unregisterConfig?: () => void;

  private worker?: Worker;
  private workerReady = false;
  private exited: Promise<void> = Promise.resolve();
  private opening?: Promise<boolean>;
  private disposal?: Promise<void>;
  private closing = false;
  private failed = false;
  private sequence = 0;
  private consecutiveQueryTimeouts = 0;
  private readonly pending = new Map<
    number,
    { resolve(value: EmbeddingWorkerResponse): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
  >();

  constructor(storage: ExperienceStorage, unregisterConfig?: () => void) {
    this.modelManager = new ExperienceEmbeddingModelManager(storage.home);
    this.unregisterConfig = unregisterConfig;
  }

  bindConfigDispose(unregister: () => void): void {
    if (this.closing) unregister();
    else this.unregisterConfig = unregister;
  }

  getStatus(): EmbeddingRuntimeStatus {
    if (this.closing) return "closed";
    if (!isExperienceSemanticSearchEnabled()) return "disabled";
    if (this.worker && this.workerReady && !this.failed) return "ready";
    if (this.opening) return "loading";
    if (this.failed) return "degraded";
    return "idle";
  }

  isReady(): boolean {
    return !this.closing && isExperienceSemanticSearchEnabled() && Boolean(this.worker) && this.workerReady && !this.failed;
  }

  async queryVector(expandedQuery: string, timeoutMs = QUERY_RPC_TIMEOUT_MS): Promise<Float32Array | null> {
    if (this.closing || !isExperienceSemanticSearchEnabled()) return null;
    const trimmed = expandedQuery.trim();
    if (!trimmed) return null;
    if (!this.isReady()) {
      void this.ensureWorkerReady();
      return null;
    }
    try {
      const response = await this.post({ op: "embedQuery", text: `${BGE_ZH_QUERY_PREFIX}${trimmed}` }, timeoutMs);
      this.consecutiveQueryTimeouts = 0;
      return response.vector ?? null;
    } catch {
      return null;
    }
  }

  getScopeMatrix(scopeDirectory: string, records: readonly ExperienceRecord[]): ScopeEmbeddingMatrix | null {
    if (this.closing || !isExperienceSemanticSearchEnabled()) return null;
    const cache = this.ensureScopeCacheLoaded(scopeDirectory);
    if (this.needsIncrementalSync(cache, records)) this.scheduleSync(scopeDirectory, records);
    if (cache.vectors.size === 0) return null;
    cache.compiled ??= compileScopeMatrix(cache.vectors);
    return cache.compiled;
  }

  scheduleSync(scopeDirectory: string, records: readonly ExperienceRecord[]): void {
    if (this.closing || !isExperienceSemanticSearchEnabled()) return;
    this.pendingSyncByDir.set(scopeDirectory, records);
    this.activeSyncLoop ??= this.drainSyncQueue().finally(() => {
      this.activeSyncLoop = undefined;
      if (!this.closing && this.pendingSyncByDir.size > 0) this.scheduleDrain();
    });
  }

  private scheduleDrain(): void {
    if (this.closing || this.activeSyncLoop || this.pendingSyncByDir.size === 0) return;
    this.activeSyncLoop = this.drainSyncQueue().finally(() => {
      this.activeSyncLoop = undefined;
    });
  }

  async syncScopeNow(scopeDirectory: string, records: readonly ExperienceRecord[]): Promise<boolean> {
    if (this.closing || !isExperienceSemanticSearchEnabled()) return false;
    await this.activeSyncLoop?.catch(() => undefined);
    const ready = await this.ensureWorkerReady();
    if (!ready || this.closing) return false;
    await this.syncSingleScope(scopeDirectory, records);
    return !this.closing && this.isReady();
  }

  onConfigurationReload(): void {
    if (!this.closing && !isExperienceSemanticSearchEnabled()) {
      this.pendingSyncByDir.clear();
    }
  }

  dispose(): Promise<void> {
    return (this.disposal ??= this.close());
  }

  private async close(): Promise<void> {
    this.closing = true;
    try {
      this.unregisterConfig?.();
    } catch {
      // Ignore config listener teardown errors.
    }
    this.unregisterConfig = undefined;
    this.abortController.abort();
    this.pendingSyncByDir.clear();
    await this.activeSyncLoop?.catch(() => undefined);
    await this.opening?.catch(() => undefined);

    const worker = this.worker;
    if (!worker) {
      this.scopeCaches.clear();
      return;
    }
    if (!this.failed) void this.post({ op: "close" }, 1_500).catch(() => undefined);
    try {
      await finishWorkerShutdown(worker, this.exited, "experience_embedding_worker_close_timeout");
    } finally {
      this.failWorker(worker);
      this.worker = undefined;
      this.workerReady = false;
      this.scopeCaches.clear();
    }
  }

  private ensureScopeCacheLoaded(scopeDirectory: string): MutableScopeEmbeddingCache {
    const existing = this.scopeCaches.get(scopeDirectory);
    if (existing) {
      this.scopeCaches.delete(scopeDirectory);
      this.scopeCaches.set(scopeDirectory, existing);
      return existing;
    }
    let loaded = new Map<string, { revision: string; vector: Float32Array }>();
    try {
      loaded = withExperienceStore(scopeDirectory, (store) =>
        store.loadEmbeddings(EXPERIENCE_EMBEDDING_MODEL_ID, EXPERIENCE_EMBEDDING_DIM),
      );
    } catch {
      loaded = new Map();
    }
    if (this.scopeCaches.size >= MAX_SCOPE_VECTOR_CACHES) {
      const oldest = this.scopeCaches.keys().next().value;
      if (oldest) this.scopeCaches.delete(oldest);
    }
    const created: MutableScopeEmbeddingCache = {
      vectors: loaded,
      compiled: loaded.size > 0 ? compileScopeMatrix(loaded) : null,
    };
    this.scopeCaches.set(scopeDirectory, created);
    return created;
  }

  private needsIncrementalSync(cache: MutableScopeEmbeddingCache, records: readonly ExperienceRecord[]): boolean {
    const nowMs = Date.now();
    const recordIds = new Set<string>();
    for (const record of records) {
      recordIds.add(record.id);
      if (!isEligibleForEmbeddingBackfill(record, nowMs)) continue;
      const existing = cache.vectors.get(record.id);
      if (!existing || existing.revision !== record.revision) return true;
    }
    for (const cachedId of cache.vectors.keys()) {
      if (!recordIds.has(cachedId)) return true;
    }
    return false;
  }

  private async drainSyncQueue(): Promise<void> {
    while (!this.closing && this.pendingSyncByDir.size > 0) {
      if (!isExperienceSemanticSearchEnabled()) {
        this.pendingSyncByDir.clear();
        return;
      }
      const nextEntry = this.pendingSyncByDir.entries().next().value;
      if (!nextEntry) break;
      const [scopeDirectory, records] = nextEntry;
      this.pendingSyncByDir.delete(scopeDirectory);
      const ready = await this.ensureWorkerReady();
      if (!ready || this.closing) return;
      try {
        await this.syncSingleScope(scopeDirectory, records);
      } catch (error) {
        if (!this.closing) {
          logger.debug("experience.embedding.sync_failed", {
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  private async syncSingleScope(scopeDirectory: string, records: readonly ExperienceRecord[]): Promise<void> {
    if (this.closing) return;
    const cache = this.ensureScopeCacheLoaded(scopeDirectory);
    const currentIds = new Set(records.map((r) => r.id));

    let persistedRevisions = new Map<string, string>();
    let allPersistedIds: string[] = [];
    withExperienceStore(scopeDirectory, (store) => {
      persistedRevisions = store.listEmbeddingRevisions(EXPERIENCE_EMBEDDING_MODEL_ID);
      allPersistedIds = store.listAllEmbeddingIds();
    });

    const orphanIds = allPersistedIds.filter((id) => !currentIds.has(id));
    if (orphanIds.length > 0 && !this.closing) {
      withExperienceStore(scopeDirectory, (store) => store.deleteEmbeddings(orphanIds));
      let mutated = false;
      for (const orphanId of orphanIds) if (cache.vectors.delete(orphanId)) mutated = true;
      if (mutated) cache.compiled = null;
    }
    for (const cachedId of [...cache.vectors.keys()]) {
      if (!currentIds.has(cachedId)) {
        cache.vectors.delete(cachedId);
        cache.compiled = null;
      }
    }

    const nowMs = Date.now();
    const toCompute = records.filter((record) => {
      if (!isEligibleForEmbeddingBackfill(record, nowMs)) return false;
      const memEntry = cache.vectors.get(record.id);
      return persistedRevisions.get(record.id) !== record.revision || !memEntry || memEntry.revision !== record.revision;
    });

    for (let offset = 0; offset < toCompute.length; offset += BACKFILL_BATCH_SIZE) {
      if (this.closing || !isExperienceSemanticSearchEnabled() || !this.isReady()) return;
      if (offset > 0) await yieldImmediate();
      const slice = toCompute.slice(offset, offset + BACKFILL_BATCH_SIZE);
      const response = await this.post({ op: "embedBatch", texts: slice.map(buildExperienceEmbeddingText) }, BATCH_RPC_TIMEOUT_MS);
      if (!response.vectors || response.vectors.length !== slice.length || this.closing) return;

      const nowIso = new Date().toISOString();
      const rows = slice.map((record, idx) => ({
        id: record.id, revision: record.revision, modelId: EXPERIENCE_EMBEDDING_MODEL_ID,
        dim: EXPERIENCE_EMBEDDING_DIM, vector: response.vectors![idx]!, updatedAt: nowIso,
      }));
      withExperienceStore(scopeDirectory, (store) => store.upsertEmbeddings(rows));
      for (const row of rows) cache.vectors.set(row.id, { revision: row.revision, vector: row.vector });
      cache.compiled = compileScopeMatrix(cache.vectors);
    }
  }

  private ensureWorkerReady(): Promise<boolean> {
    if (this.closing || !isExperienceSemanticSearchEnabled()) return Promise.resolve(false);
    if (this.worker && this.workerReady && !this.failed) return Promise.resolve(true);
    return (this.opening ??= this.spawnWorker().finally(() => {
      this.opening = undefined;
    }));
  }

  private async spawnWorker(): Promise<boolean> {
    await yieldImmediate();
    await this.exited;
    if (this.closing || !isExperienceSemanticSearchEnabled()) return false;

    const assets: ResolvedEmbeddingModelAssets | null = await this.modelManager.ensureAssets(this.abortController.signal);
    if (!assets || this.closing) return false;

    const current = fileURLToPath(import.meta.url);
    const entry = new URL(
      current.endsWith(".cjs")
        ? "./experience-embedding-worker.cjs"
        : current.endsWith(".ts")
          ? "./embedding-worker.ts"
          : "./embedding-worker.js",
      import.meta.url,
    );
    const workerData: EmbeddingWorkerOptions = { modelOnnxPath: assets.modelOnnxPath, vocabPath: assets.vocabPath };

    let worker: Worker;
    try {
      worker = entry.pathname.endsWith(".ts")
        ? new Worker(
            `require(${JSON.stringify(createRequire(import.meta.url).resolve("tsx/cjs"))});require(${JSON.stringify(fileURLToPath(entry))});`,
            { eval: true, workerData },
          )
        : new Worker(entry, { workerData });
    } catch (error) {
      this.failed = true;
      logger.warn("experience.embedding.worker_spawn_failed", { reason: error instanceof Error ? error.message : String(error) });
      return false;
    }

    this.worker = worker;
    this.workerReady = false;
    this.failed = false;
    this.consecutiveQueryTimeouts = 0;
    this.exited = new Promise((resolve) => worker.once("exit", () => resolve()));

    worker.on("message", (message: EmbeddingWorkerResponse) => {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message);
    });
    worker.on("error", () => this.failWorker(worker));
    worker.on("exit", () => this.failWorker(worker));

    try {
      await this.post({ op: "ready" }, READY_RPC_TIMEOUT_MS);
      if (this.closing || this.worker !== worker || this.failed) {
        await worker.terminate();
        return false;
      }
      this.workerReady = true;
      return true;
    } catch (error) {
      this.failWorker(worker);
      await worker.terminate().catch(() => undefined);
      if (!this.closing) {
        logger.warn("experience.embedding.worker_init_failed", { reason: error instanceof Error ? error.message : String(error) });
      }
      return false;
    }
  }

  private failWorker(worker: Worker): void {
    if (this.worker !== worker) return;
    this.failed = true;
    this.workerReady = false;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("experience_embedding_worker_unavailable"));
    }
    this.pending.clear();
  }

  private post(command: EmbeddingWorkerCommand, timeoutMs: number): Promise<EmbeddingWorkerResponse> {
    const worker = this.worker;
    if (!worker || this.failed) return Promise.reject(new Error("experience_embedding_worker_unavailable"));
    if (this.pending.size >= 64) return Promise.reject(new Error("experience_embedding_worker_busy"));
    const id = ++this.sequence;
    return new Promise<EmbeddingWorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (command.op === "embedQuery") {
          this.consecutiveQueryTimeouts += 1;
          if (this.consecutiveQueryTimeouts >= 3) {
            this.failWorker(worker);
            void worker.terminate();
          }
        } else if (command.op !== "close") {
          this.failWorker(worker);
          void worker.terminate();
        }
        reject(new Error(`experience_embedding_rpc_timeout:${command.op}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.postMessage({ id, command });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.failWorker(worker);
        void worker.terminate();
        reject(error instanceof Error ? error : new Error("experience_embedding_post_failed"));
      }
    });
  }
}
