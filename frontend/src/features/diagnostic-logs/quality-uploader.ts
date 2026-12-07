import { useEffect } from "react";
import {
  QUALITY_LIMITS,
  QUALITY_PERF_LIMITS,
  type QualityEvent,
  type QualityPerfRecordInput,
} from "@runweave/shared/quality-workflow";
import type { DiagnosticLogRecord } from "@runweave/shared/diagnostic-logs";
import { runtimeBuildInfo } from "@runweave/shared/runtime-version";
import {
  diagnosticLaunchId,
  setActionDiagnosticObserver,
} from "../../lib/action-diagnostics";
import { qualityApi } from "../../services/quality-workflow";
import { HttpError } from "../../services/http";
import { QualityQueue } from "./quality-queue";
import { QualityPerfQueue } from "./quality-perf-queue";

const uploaders = new Map<string, QualityUploader>();

export type PerfTelemetryInput =
  | {
      kind: "terminal_output_paint";
      terminalSessionId?: string;
      operationId?: string;
      writeMs: number;
      paintMs: number;
    }
  | {
      kind: "terminal_render_jank";
      terminalSessionId?: string;
      operationId?: string;
      maxLongTaskMs: number;
      countInWindow: number;
    }
  | {
      kind: "connection_recover_stages";
      terminalSessionId?: string;
      operationId?: string;
      recoveryMode: "snapshot" | "resume" | "live_only";
      ticketMs?: number;
      wsHandshakeMs?: number;
      recoveryMs?: number;
    };

class QualityUploader {
  private queue?: QualityQueue;
  private perfQueue?: QualityPerfQueue;
  private perfEnabled = false;
  private timer?: ReturnType<typeof setTimeout>;
  private perfTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private busy = false;
  private perfBusy = false;
  private failures = 0;
  private perfFailures = 0;

  constructor(private apiBase: string, private token: string) {}

  async start() {
    if (this.timer) clearTimeout(this.timer);
    if (this.perfTimer) clearTimeout(this.perfTimer);
    try {
      const capability = await qualityApi(this.apiBase, this.token).capabilities();
      if (this.stopped || !capability.enabled || capability.schemaVersion !== 1 || !capability.backendId) return;
      const backendId = capability.backendId;
      this.queue = await navigator.locks.request(
        `runweave.quality.v1.${backendId}`,
        () => new QualityQueue(backendId),
      );
      this.schedule(0);

      if (capability.perfTelemetry?.enabled === true) {
        this.perfQueue = await navigator.locks.request(
          `runweave.quality.perf.v1.${backendId}`,
          () => new QualityPerfQueue(backendId),
        );
        await this.perfQueue.resume().catch(() => undefined);
        this.perfEnabled = true;
        this.schedulePerf(0);
      } else {
        this.perfEnabled = false;
      }
    } catch {
      if (!this.stopped) {
        this.timer = setTimeout(() => {
          void this.start();
        }, 60_000);
      }
    }
  }

  observer(terminalSessionId?: string, attemptId?: string) {
    // Freeze the queue and backend at operation start, even if the UI switches computers.
    const queue = this.queue;
    if (!queue) return undefined;
    return (record: DiagnosticLogRecord) => {
      const d = record.details as Record<string, unknown>;
      const event: Omit<QualityEvent, "seq"> = {
        at: record.at,
        action: record.message as QualityEvent["action"],
        stage: d.stage as QualityEvent["stage"],
        operationId: d.operationId as string,
        launchId: d.launchId as string,
        elapsedMs: d.elapsedMs as number,
        appVersion: d.app_version as string,
        buildId: d.build_id as string,
        sourceRevision: d.source_revision as string,
        sourceState: d.source_state as QualityEvent["sourceState"],
        ...(terminalSessionId ? { terminalSessionId } : {}),
        ...(attemptId ? { attemptId } : {}),
        ...(d.failureCode ? { failureCode: d.failureCode as string } : {}),
        ...(typeof d.status === "number" ? { status: d.status } : {}),
        ...(typeof d.closeCode === "number" ? { closeCode: d.closeCode } : {}),
        ...(d.relatedOperationId ? { relatedOperationId: d.relatedOperationId as string } : {}),
      };
      void queue
        .enqueue(event)
        .then(() => {
          if (queue.snapshot().events.length >= 64 || event.stage === "failed") {
            this.schedule(1000);
          }
        })
        .catch(() => {
          /* Previous durable data remains available. */
        });
    };
  }

  recordPerf(input: PerfTelemetryInput) {
    const queue = this.perfQueue;
    if (!this.perfEnabled || !queue || this.stopped) return;
    if (
      input.kind === "terminal_render_jank" &&
      (input.maxLongTaskMs < QUALITY_PERF_LIMITS.minJankDurationMs ||
        input.countInWindow < 1)
    ) {
      return;
    }
    const info = runtimeBuildInfo();
    const base = {
      at: new Date().toISOString(),
      operationId:
        input.operationId && /^[a-zA-Z0-9_-]{1,128}$/.test(input.operationId)
          ? input.operationId
          : crypto.randomUUID(),
      launchId: diagnosticLaunchId,
      appVersion: info.version,
      buildId: info.buildId ?? "unknown",
      sourceRevision: info.sourceRevision ?? "unknown",
      sourceState: (info.sourceDirty === undefined
        ? "unknown"
        : info.sourceDirty
          ? "modified"
          : "clean") as "clean" | "modified" | "unknown",
      ...(input.terminalSessionId
        ? { terminalSessionId: input.terminalSessionId }
        : {}),
    };

    let record: QualityPerfRecordInput;
    if (input.kind === "terminal_output_paint") {
      record = {
        ...base,
        kind: "terminal_output_paint",
        writeMs: Math.max(0, Math.min(120_000, Math.round(input.writeMs))),
        paintMs: Math.max(0, Math.min(120_000, Math.round(input.paintMs))),
      };
    } else if (input.kind === "terminal_render_jank") {
      record = {
        ...base,
        kind: "terminal_render_jank",
        maxLongTaskMs: Math.max(
          QUALITY_PERF_LIMITS.minJankDurationMs,
          Math.min(120_000, Math.round(input.maxLongTaskMs)),
        ),
        countInWindow: Math.max(1, Math.min(10_000, Math.round(input.countInWindow))),
      };
    } else {
      record = {
        ...base,
        kind: "connection_recover_stages",
        recoveryMode: input.recoveryMode,
        ...(typeof input.ticketMs === "number" && Number.isFinite(input.ticketMs)
          ? { ticketMs: Math.max(0, Math.min(120_000, Math.round(input.ticketMs))) }
          : {}),
        ...(typeof input.wsHandshakeMs === "number" &&
        Number.isFinite(input.wsHandshakeMs)
          ? {
              wsHandshakeMs: Math.max(
                0,
                Math.min(120_000, Math.round(input.wsHandshakeMs)),
              ),
            }
          : {}),
        ...(typeof input.recoveryMs === "number" &&
        Number.isFinite(input.recoveryMs)
          ? {
              recoveryMs: Math.max(
                0,
                Math.min(120_000, Math.round(input.recoveryMs)),
              ),
            }
          : {}),
      };
    }

    void queue
      .enqueue(record)
      .then((enqueued) => {
        if (enqueued && (queue.snapshot().records.length >= 16 || record.kind === "terminal_render_jank")) {
          this.schedulePerf(1000);
        }
      })
      .catch(() => {
        /* Best-effort telemetry; never disrupt terminal UI. */
      });
  }

  private schedule(delay: number) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.flush();
    }, delay);
  }

  private schedulePerf(delay: number) {
    if (this.stopped || !this.perfEnabled) return;
    if (this.perfTimer) clearTimeout(this.perfTimer);
    this.perfTimer = setTimeout(() => {
      void this.flushPerf();
    }, delay);
  }

  private async flush() {
    if (this.stopped || this.busy || !this.queue) return;
    const snapshot = this.queue.snapshot();
    if (snapshot.blocked) return;
    if (!snapshot.events.length && !snapshot.droppedRanges.length) {
      this.schedule(30_000);
      return;
    }
    this.busy = true;
    let sentBatchSeqs: number[] = [];
    try {
      const events = snapshot.events.slice(0, QUALITY_LIMITS.batchEvents);
      const droppedRanges = snapshot.droppedRanges.slice(0, 128);
      sentBatchSeqs = events.map((e) => e.seq);
      const sentThrough = Math.max(
        0,
        ...sentBatchSeqs,
        ...droppedRanges.map((r) => r.through),
      );
      const receipt = await qualityApi(this.apiBase, this.token).upload({
        schemaVersion: 1,
        backendId: snapshot.backendId,
        sourceId: snapshot.sourceId,
        streamId: snapshot.streamId,
        client: window.electronAPI?.isElectron ? "desktop" : "web",
        uploadedAt: new Date().toISOString(),
        events,
        droppedRanges,
      });
      await this.queue.acknowledge(receipt.ackThrough, sentThrough);
      this.failures = 0;
      this.schedule(this.queue.snapshot().events.length ? 1100 : 30_000);
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.status === 403 &&
        error.code === "terminal_not_owned"
      ) {
        const rawIds = (
          error.details as { terminalSessionIds?: unknown } | undefined
        )?.terminalSessionIds;
        const ids = Array.isArray(rawIds)
          ? rawIds.filter(
              (value): value is string =>
                typeof value === "string" && value.length > 0,
            )
          : [];
        const removed = await this.queue.dropRejectedTerminals(
          ids,
          sentBatchSeqs,
        );
        this.schedule(removed > 0 ? 1100 : 60_000);
      } else if (
        error instanceof HttpError &&
        [400, 409, 413].includes(error.status)
      ) {
        await this.queue.block(`HTTP_${error.status}`);
      } else if (
        error instanceof HttpError &&
        [401, 403, 404].includes(error.status)
      ) {
        this.schedule(60_000);
      } else {
        this.schedule(
          Math.min(300_000, 1000 * 2 ** Math.min(8, ++this.failures)) +
            Math.random() * 1000,
        );
      }
    } finally {
      this.busy = false;
    }
  }

  private async renegotiatePerfCapability(status: number): Promise<void> {
    if (!this.perfQueue) return;
    try {
      const capability = await qualityApi(this.apiBase, this.token).capabilities();
      if (capability.perfTelemetry?.enabled !== true) {
        this.perfEnabled = false;
        await this.perfQueue.pause(`BACKEND_UNSUPPORTED_${status}`);
        return;
      }
    } catch {
      // Fall through to pause on persistent 400 or retry on 404.
    }
    if (status === 400) {
      this.perfEnabled = false;
      await this.perfQueue.pause("HTTP_400");
    } else {
      this.schedulePerf(60_000);
    }
  }

  private async flushPerf() {
    if (this.stopped || this.perfBusy || !this.perfQueue || !this.perfEnabled) {
      return;
    }
    const snapshot = this.perfQueue.snapshot();
    if (snapshot.pausedReason) return;
    if (!snapshot.records.length && !snapshot.droppedRanges.length) {
      this.schedulePerf(30_000);
      return;
    }
    this.perfBusy = true;
    let sentBatchSeqs: number[] = [];
    try {
      const records = snapshot.records.slice(0, QUALITY_PERF_LIMITS.batchRecords);
      const droppedRanges = snapshot.droppedRanges.slice(0, 128);
      sentBatchSeqs = records.map((r) => r.seq);
      const sentThrough = Math.max(
        0,
        ...sentBatchSeqs,
        ...droppedRanges.map((r) => r.through),
      );
      const receipt = await qualityApi(this.apiBase, this.token).uploadPerf({
        schemaVersion: 1,
        backendId: snapshot.backendId,
        sourceId: snapshot.sourceId,
        streamId: snapshot.streamId,
        client: window.electronAPI?.isElectron ? "desktop" : "web",
        uploadedAt: new Date().toISOString(),
        records,
        droppedRanges,
      });
      await this.perfQueue.acknowledge(receipt.ackThrough, sentThrough);
      this.perfFailures = 0;
      this.schedulePerf(this.perfQueue.snapshot().records.length ? 1100 : 30_000);
    } catch (error) {
      if (
        error instanceof HttpError &&
        error.status === 403 &&
        error.code === "terminal_not_owned"
      ) {
        const rawIds = (
          error.details as { terminalSessionIds?: unknown } | undefined
        )?.terminalSessionIds;
        const ids = Array.isArray(rawIds)
          ? rawIds.filter(
              (value): value is string =>
                typeof value === "string" && value.length > 0,
            )
          : [];
        const removed = await this.perfQueue.dropRejectedTerminals(
          ids,
          sentBatchSeqs,
        );
        this.schedulePerf(removed > 0 ? 1100 : 60_000);
      } else if (
        error instanceof HttpError &&
        (error.status === 404 || error.status === 400)
      ) {
        await this.renegotiatePerfCapability(error.status);
      } else if (
        error instanceof HttpError &&
        [409, 413].includes(error.status)
      ) {
        this.perfEnabled = false;
        await this.perfQueue.pause(`HTTP_${error.status}`);
      } else if (
        error instanceof HttpError &&
        [401, 403].includes(error.status)
      ) {
        this.schedulePerf(60_000);
      } else {
        // Includes 503 perf_storage_busy, 429, and network failures — retry with backoff.
        this.schedulePerf(
          Math.min(300_000, 1000 * 2 ** Math.min(8, ++this.perfFailures)) +
            Math.random() * 1000,
        );
      }
    } finally {
      this.perfBusy = false;
    }
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.perfTimer) clearTimeout(this.perfTimer);
  }
}

export function recordPerfTelemetry(
  apiBase: string,
  input: PerfTelemetryInput,
): void {
  try {
    uploaders.get(apiBase)?.recordPerf(input);
  } catch {
    /* Best-effort telemetry; never disrupt business flow. */
  }
}

setActionDiagnosticObserver((action, context, operationId) => {
  if (
    (action !== "terminal_send" && action !== "connection_recover") ||
    !context?.apiBase
  ) {
    return undefined;
  }
  return uploaders
    .get(context.apiBase)
    ?.observer(
      context.terminalSessionId,
      action === "connection_recover" ? operationId : undefined,
    );
});

export function useQualityUploader(
  apiBase: string,
  token: string | null | undefined,
) {
  useEffect(() => {
    if (!token) return;
    const uploader = new QualityUploader(apiBase, token);
    uploaders.set(apiBase, uploader);
    void uploader.start();
    const resume = () => {
      if (document.visibilityState === "visible") void uploader.start();
    };
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      if (uploaders.get(apiBase) === uploader) uploaders.delete(apiBase);
      uploader.stop();
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [apiBase, token]);
}
