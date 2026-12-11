import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { logger } from "../logging/index";
import { finishWorkerShutdown } from "../utils/worker-shutdown";
import type { QualityBatch, QualityContextRequest, QualityContextPage, QualityCoverage, QualityEvidence, QualityLatencyBaselinesResponse, QualityLedger, QualityLedgerCommit, QualityPage, QualityPerfBatch, QualityReceipt } from "@runweave/shared/quality-workflow";
import type { LogCheckpoint } from "./database";
import type { RecentQualityFault } from "./observing-audit";
import type { PerfDatabaseLimits } from "./perf-database";

export class QualityStoreError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details?: unknown) { super(code); }
}
export interface QualityLatencyWindowSlice {
  count: number;
  p50Ms: number;
  p90Ms: number;
  maxMs: number;
}
export interface QualityLatencyWindowComparisonItem {
  client: "desktop" | "web" | "ios";
  action: "terminal_send" | "connection_recover" | "terminal_output_paint";
  recent24h: QualityLatencyWindowSlice | null;
  priorBaseline: QualityLatencyWindowSlice | null;
}
export type QualityCommand =
  | { op: "ingest"; batch: QualityBatch; projects: Record<string, string | null>; checkpoint?: LogCheckpoint }
  | { op: "ingestPerf"; batch: QualityPerfBatch }
  | { op: "events"; cursor?: string; limit: number } | { op: "coverage" } | { op: "ledger"; issueId?: string }
  | { op: "latencyBaselines" } | { op: "latencyWindowComparison"; recentSinceIso: string; baselineSinceIso: string }
  | { op: "eventsByIds"; ids: number[] }
  | { op: "resolveKnownTerminals"; ids: string[] }
  | { op: "recordKnownTerminals"; entries: { terminalSessionId: string; projectId: string | null }[] }
  | { op: "context"; request: QualityContextRequest }
  | { op: "commit"; request: QualityLedgerCommit } | { op: "recentFaults"; sinceIso: string } | { op: "offsets" } | { op: "close" } | { op: "ready" };

export interface QualityStoreLimits {
  maxBytes?: number;
  retentionDays?: number;
  perfLimits?: PerfDatabaseLimits;
}

export interface QualityStoreOptions {
  requestTimeoutMs?: number;
  maxRestartsInWindow?: number;
  restartWindowMs?: number;
  circuitCooldownMs?: number;
  stallGraceMs?: number;
  heartbeatIntervalMs?: number;
  wakeGapThresholdMs?: number;
  retireTimeoutMs?: number;
  /** When true, transient startup failures keep the store alive so subsequent calls can auto-rebuild. */
  allowDeferredReady?: boolean;
  /** Optional worker factory hook for deterministic resilience verification. */
  workerFactory?: (workerData: Record<string, unknown>, generation: number) => Worker;
}

interface ResolvedQualityStoreOptions {
  requestTimeoutMs: number;
  maxRestartsInWindow: number;
  restartWindowMs: number;
  circuitCooldownMs: number;
  stallGraceMs: number;
  heartbeatIntervalMs: number;
  wakeGapThresholdMs: number;
  retireTimeoutMs: number;
  workerFactory?: (workerData: Record<string, unknown>, generation: number) => Worker;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
  extended: boolean;
}

interface WorkerGeneration {
  readonly generation: number;
  readonly worker: Worker;
  readonly pending: Map<number, PendingRequest>;
  readonly exit: Promise<void>;
  failed: boolean;
}

const FATAL_ERROR_CODES = new Set([
  "unsupported_quality_schema",
  "unsupported_perf_telemetry_schema",
  "backend_mismatch",
  "quality_store_closed",
]);

function isFatalStoreError(error: unknown): boolean {
  return error instanceof QualityStoreError && FATAL_ERROR_CODES.has(error.code);
}

function defaultWorkerFactory(workerData: Record<string, unknown>): Worker {
  const current = fileURLToPath(import.meta.url);
  const entry = new URL(
    current.endsWith(".cjs")
      ? "./quality-workflow-sqlite-worker.cjs"
      : current.endsWith(".ts")
        ? "./sqlite-worker.ts"
        : "./sqlite-worker.js",
    import.meta.url,
  );
  return entry.pathname.endsWith(".ts")
    ? new Worker(
        `require(${JSON.stringify(createRequire(import.meta.url).resolve("tsx/cjs"))});require(${JSON.stringify(fileURLToPath(entry))});`,
        { eval: true, workerData },
      )
    : new Worker(entry, { workerData });
}

export class QualityStore {
  private readonly workerData: Record<string, unknown>;
  private readonly options: ResolvedQualityStoreOptions;
  private generation = 0;
  private active: WorkerGeneration | null = null;
  private spawning: Promise<WorkerGeneration> | null = null;
  private retiringExit: Promise<void> | null = null;
  private fatalFailure: Error | null = null;
  private closing = false;
  private disposal?: Promise<void>;
  private nextId = 0;
  private restartTimestamps: number[] = [];
  private circuitOpenUntil = 0;
  private totalRestartCount = 0;
  private lastLoopTickAt = Date.now();
  private lastWakeAt = 0;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private constructor(
    file: string,
    backendId: string,
    limits?: QualityStoreLimits,
    options?: QualityStoreOptions,
  ) {
    this.workerData = { file, backendId, ...limits };
    this.options = {
      requestTimeoutMs: options?.requestTimeoutMs ?? 15_000,
      maxRestartsInWindow: options?.maxRestartsInWindow ?? 3,
      restartWindowMs: options?.restartWindowMs ?? 300_000,
      circuitCooldownMs: options?.circuitCooldownMs ?? 60_000,
      stallGraceMs: options?.stallGraceMs ?? 15_000,
      heartbeatIntervalMs: options?.heartbeatIntervalMs ?? 2_000,
      wakeGapThresholdMs: options?.wakeGapThresholdMs ?? 5_000,
      retireTimeoutMs: options?.retireTimeoutMs ?? 3_000,
      workerFactory: options?.workerFactory,
    };
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      this.detectWakeGap(now);
      this.lastLoopTickAt = now;
    }, this.options.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  static async create(
    file: string,
    backendId: string,
    limits?: QualityStoreLimits,
    options?: QualityStoreOptions,
  ): Promise<QualityStore> {
    const store = new QualityStore(file, backendId, limits, options);
    try {
      await store.ensureWorker(true);
      return store;
    } catch (error) {
      if (options?.allowDeferredReady && !isFatalStoreError(error)) {
        logger.warn("quality.initialize.failed", {
          component: "quality-workflow",
          deferredRecovery: true,
          errorCode: error instanceof QualityStoreError ? error.code : error instanceof Error ? error.name : "unknown",
        });
        return store;
      }
      await store.dispose().catch(() => undefined);
      throw error;
    }
  }

  getDiagnostics(): { generation: number; restartCount: number; circuitOpen: boolean } {
    return {
      generation: this.generation,
      restartCount: this.totalRestartCount,
      circuitOpen: Date.now() < this.circuitOpenUntil,
    };
  }

  private detectWakeGap(now: number): boolean {
    if (now - this.lastLoopTickAt > this.options.wakeGapThresholdMs) {
      this.lastWakeAt = now;
      this.lastLoopTickAt = now;
      return true;
    }
    return false;
  }

  private pruneRestartWindow(now: number): number[] {
    const cutoff = now - this.options.restartWindowMs;
    this.restartTimestamps = this.restartTimestamps.filter((ts) => ts >= cutoff);
    return this.restartTimestamps;
  }

  private trackRetiringExit(exitPromise: Promise<void>): void {
    this.retiringExit = exitPromise;
    void exitPromise.finally(() => {
      if (this.retiringExit === exitPromise) {
        this.retiringExit = null;
      }
    });
  }

  private rejectGenerationPending(gen: WorkerGeneration, error: Error): number {
    const inFlightCount = gen.pending.size;
    for (const item of gen.pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    gen.pending.clear();
    return inFlightCount;
  }

  private recycleGeneration(
    gen: WorkerGeneration,
    reason: string,
    error: Error,
    options?: { skipTerminate?: boolean; silent?: boolean },
  ): void {
    if (gen.failed) return;
    gen.failed = true;
    if (this.active === gen) {
      this.active = null;
    }
    if (isFatalStoreError(error)) {
      this.fatalFailure ??= error;
    }
    const inFlightCount = this.rejectGenerationPending(gen, error);
    if (!options?.silent) {
      logger.warn("quality.store.worker_recycled", {
        component: "quality-workflow",
        generation: gen.generation,
        reason,
        inFlightCount,
        restartCountInWindow: this.pruneRestartWindow(Date.now()).length,
      });
    }
    if (!options?.skipTerminate) {
      this.trackRetiringExit(gen.exit);
      void gen.worker.terminate().catch(() => undefined);
    }
  }

  private spawnGeneration(): WorkerGeneration {
    const generation = ++this.generation;
    const worker = this.options.workerFactory
      ? this.options.workerFactory(this.workerData, generation)
      : defaultWorkerFactory(this.workerData);
    let resolveExit!: () => void;
    const exit = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    const gen: WorkerGeneration = {
      generation,
      worker,
      pending: new Map(),
      exit,
      failed: false,
    };

    worker.on(
      "message",
      (message: { id: number; result?: unknown; error?: { status: number; code: string; details?: unknown } }) => {
        const pending = gen.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        gen.pending.delete(message.id);
        if (message.error) {
          const storeError = new QualityStoreError(
            message.error.status,
            message.error.code,
            message.error.details,
          );
          if (isFatalStoreError(storeError)) {
            this.fatalFailure ??= storeError;
          }
          pending.reject(storeError);
        } else {
          pending.resolve(message.result);
        }
      },
    );

    worker.on("error", (error) => {
      const storeError =
        error instanceof QualityStoreError
          ? error
          : new QualityStoreError(503, "quality_store_unavailable", error instanceof Error ? error.message : String(error));
      this.recycleGeneration(gen, "worker_error", storeError);
    });

    worker.on("exit", () => {
      resolveExit();
      if (!this.closing && !gen.failed) {
        this.recycleGeneration(gen, "worker_exit", new QualityStoreError(503, "quality_store_unavailable"));
      }
    });

    return gen;
  }

  private sendToGeneration<T>(gen: WorkerGeneration, command: QualityCommand): Promise<T> {
    if (gen.failed) {
      return Promise.reject(new QualityStoreError(503, "quality_store_unavailable"));
    }
    const id = ++this.nextId;
    const startedAt = Date.now();
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRequest = {
        resolve: (value) => resolve(value as T),
        reject,
        startedAt,
        extended: false,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
      };

      const armTimeout = (delayMs: number) =>
        setTimeout(() => {
          if (!gen.pending.has(id)) return;
          const now = Date.now();
          this.detectWakeGap(now);
          if (this.lastWakeAt >= entry.startedAt && !entry.extended) {
            entry.extended = true;
            entry.timer = armTimeout(this.options.stallGraceMs);
            return;
          }
          this.recycleGeneration(
            gen,
            "quality_store_timeout",
            new QualityStoreError(503, "quality_store_timeout"),
          );
        }, delayMs);

      entry.timer = armTimeout(this.options.requestTimeoutMs);
      gen.pending.set(id, entry);
      try {
        gen.worker.postMessage({ id, command });
      } catch {
        this.recycleGeneration(
          gen,
          "worker_post_failed",
          new QualityStoreError(503, "quality_store_unavailable"),
        );
      }
    });
  }

  private async waitForRetiringWorker(): Promise<void> {
    const retiring = this.retiringExit;
    if (!retiring) return;
    let exited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        retiring.then(() => {
          exited = true;
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.options.retireTimeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!exited) {
      throw new QualityStoreError(503, "quality_store_unavailable");
    }
  }

  private ensureWorker(isInitial = false): Promise<WorkerGeneration> {
    if (this.fatalFailure) return Promise.reject(this.fatalFailure);
    if (this.closing) return Promise.reject(new QualityStoreError(503, "quality_store_closed"));
    if (this.active && !this.active.failed) return Promise.resolve(this.active);
    if (this.spawning) return this.spawning;

    const spawnPromise = (async () => {
      let halfOpen = false;
      if (!isInitial) {
        await this.waitForRetiringWorker();
        if (this.fatalFailure) throw this.fatalFailure;
        if (this.closing) throw new QualityStoreError(503, "quality_store_closed");

        const now = Date.now();
        if (this.circuitOpenUntil > 0) {
          if (now < this.circuitOpenUntil) {
            throw new QualityStoreError(503, "quality_store_unavailable");
          }
          this.circuitOpenUntil = 0;
          this.restartTimestamps = [];
          halfOpen = true;
        } else if (this.pruneRestartWindow(now).length >= this.options.maxRestartsInWindow) {
          this.circuitOpenUntil = now + this.options.circuitCooldownMs;
          throw new QualityStoreError(503, "quality_store_unavailable");
        }
      }

      if (this.fatalFailure) throw this.fatalFailure;
      if (this.closing) throw new QualityStoreError(503, "quality_store_closed");

      if (!isInitial) {
        this.restartTimestamps.push(Date.now());
        this.totalRestartCount += 1;
      }

      const nextGen = this.spawnGeneration();
      try {
        await this.sendToGeneration(nextGen, { op: "ready" });
      } catch (error) {
        if (isFatalStoreError(error)) {
          this.fatalFailure ??= error as Error;
        } else if (halfOpen) {
          this.circuitOpenUntil = Date.now() + this.options.circuitCooldownMs;
        }
        const err = error instanceof Error ? error : new QualityStoreError(503, "quality_store_unavailable");
        this.recycleGeneration(nextGen, "ready_failed", err);
        throw err;
      }

      if (this.closing || this.fatalFailure) {
        const closedErr = this.fatalFailure ?? new QualityStoreError(503, "quality_store_closed");
        void this.sendToGeneration(nextGen, { op: "close" }).catch(() => undefined);
        this.recycleGeneration(nextGen, "closing_during_spawn", closedErr, { silent: true });
        throw closedErr;
      }

      this.active = nextGen;
      return nextGen;
    })();

    this.spawning = spawnPromise;
    void spawnPromise
      .catch(() => undefined)
      .finally(() => {
        if (this.spawning === spawnPromise) {
          this.spawning = null;
        }
      });
    return spawnPromise;
  }

  private async request<T>(command: QualityCommand): Promise<T> {
    if (this.fatalFailure) throw this.fatalFailure;
    if (this.closing) throw new QualityStoreError(503, "quality_store_closed");
    const gen = await this.ensureWorker(false);
    if (this.fatalFailure) throw this.fatalFailure;
    if (this.closing) throw new QualityStoreError(503, "quality_store_closed");
    return this.sendToGeneration<T>(gen, command);
  }

  ingest(batch: QualityBatch, projects: Record<string, string | null>, checkpoint?: LogCheckpoint) { return this.request<QualityReceipt>({ op: "ingest", batch, projects, checkpoint }); }
  ingestPerf(batch: QualityPerfBatch) { return this.request<QualityReceipt>({ op: "ingestPerf", batch }); }
  events(cursor?: string, limit = 200) { return this.request<QualityPage>({ op: "events", cursor, limit }); }
  context(request: QualityContextRequest) { return this.request<QualityContextPage>({ op: "context", request }); }
  coverage() { return this.request<QualityCoverage>({ op: "coverage" }); }
  ledger(issueId?: string) { return this.request<QualityLedger>({ op: "ledger", issueId }); }
  latencyBaselines() { return this.request<QualityLatencyBaselinesResponse>({ op: "latencyBaselines" }); }
  latencyWindowComparison(recentSinceIso: string, baselineSinceIso: string) {
    return this.request<QualityLatencyWindowComparisonItem[]>({ op: "latencyWindowComparison", recentSinceIso, baselineSinceIso });
  }
  eventsByIds(ids: number[]) { return this.request<{ events: QualityEvidence[]; expiredCount: number }>({ op: "eventsByIds", ids }); }
  resolveKnownTerminals(ids: string[]) { return this.request<Record<string, string | null>>({ op: "resolveKnownTerminals", ids }); }
  recordKnownTerminals(entries: { terminalSessionId: string; projectId: string | null }[]) { return this.request<void>({ op: "recordKnownTerminals", entries }); }
  commit(request: QualityLedgerCommit) { return this.request<{ revision: number; replayed: boolean }>({ op: "commit", request }); }
  recentFaults(sinceIso: string) { return this.request<RecentQualityFault[]>({ op: "recentFaults", sinceIso }); }
  offsets() { return this.request<Record<string, { identity: string; offset: number; missing?: boolean; fileName?: string; mtimeMs?: number; size?: number }>>({ op: "offsets" }); }

  dispose(): Promise<void> { return this.disposal ??= this.close(); }

  private async close() {
    this.closing = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.spawning) {
      await this.spawning.catch(() => undefined);
    }
    const activeGen = this.active;
    this.active = null;
    const closedError = new QualityStoreError(503, "quality_store_closed");
    try {
      if (activeGen && !activeGen.failed) {
        void this.sendToGeneration(activeGen, { op: "close" }).catch(() => undefined);
        await finishWorkerShutdown(activeGen.worker, activeGen.exit, "quality_worker_close_timeout");
      }
      if (this.retiringExit) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.retiringExit,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, this.options.retireTimeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    } finally {
      if (activeGen && !activeGen.failed) {
        this.recycleGeneration(activeGen, "store_closed", closedError, { skipTerminate: true, silent: true });
      }
      this.fatalFailure ??= closedError;
    }
  }
}
