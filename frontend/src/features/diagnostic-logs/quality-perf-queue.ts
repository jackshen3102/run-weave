import {
  QUALITY_PERF_LIMITS,
  type QualityPerfRecord,
  type QualityPerfRecordInput,
  type QualityRange,
} from "@runweave/shared/quality-workflow";

const perfTextEncoder = new TextEncoder();

export interface PerfQueueState {
  schemaVersion: 1;
  backendId: string;
  sourceId: string;
  streamId: string;
  nextSeq: number;
  records: QualityPerfRecord[];
  droppedRanges: QualityRange[];
  hourlyBytes: Record<string, number>;
  pausedReason?: string;
}

function utcHourBucket(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 13);
}

function pruneHourlyBytes(
  hourlyBytes: Record<string, number>,
  nowMs = Date.now(),
): Record<string, number> {
  const cutoff = utcHourBucket(nowMs - 23 * 3_600_000);
  const next: Record<string, number> = {};
  for (const [hour, bytes] of Object.entries(hourlyBytes)) {
    if (hour >= cutoff && Number.isFinite(bytes) && bytes > 0) {
      next[hour] = bytes;
    }
  }
  return next;
}

function sumRolling24hBytes(hourlyBytes: Record<string, number>): number {
  let total = 0;
  for (const bytes of Object.values(hourlyBytes)) {
    if (Number.isFinite(bytes) && bytes > 0) total += bytes;
  }
  return total;
}

function mergeRanges(ranges: QualityRange[]): QualityRange[] {
  const sorted = [...ranges].sort(
    (a, b) => a.from - b.from || a.through - b.through,
  );
  const merged: QualityRange[] = [];
  for (const range of sorted) {
    const previous = merged.at(-1);
    if (
      previous &&
      previous.reason === range.reason &&
      range.from <= previous.through + 1
    ) {
      previous.through = Math.max(previous.through, range.through);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * Physically isolated localStorage queue for performance telemetry (`perf-telemetry.sqlite`).
 * Never mixes with the core V1 queue (`runweave.quality.v1.<backendId>`), ensuring
 * independent seq/streamId, independent 24h byte budgets, and safe bidirectional rollbacks.
 */
export class QualityPerfQueue {
  private state: PerfQueueState;
  readonly key: string;

  constructor(backendId: string) {
    this.key = `runweave.quality.perf.v1.${backendId}`;
    const fresh = (): PerfQueueState => ({
      schemaVersion: 1,
      backendId,
      sourceId: crypto.randomUUID(),
      streamId: crypto.randomUUID(),
      nextSeq: 1,
      records: [],
      droppedRanges: [],
      hourlyBytes: {},
    });
    this.state = fresh();
    const raw = localStorage.getItem(this.key);
    if (raw) {
      try {
        const value = JSON.parse(raw) as PerfQueueState;
        if (
          value.schemaVersion !== 1 ||
          value.backendId !== backendId ||
          !Array.isArray(value.records) ||
          !Array.isArray(value.droppedRanges) ||
          !Number.isSafeInteger(value.nextSeq) ||
          value.nextSeq < 1 ||
          !value.sourceId ||
          !value.streamId ||
          value.records.some(
            (r) => !Number.isSafeInteger(r.seq) || r.seq >= value.nextSeq,
          )
        ) {
          throw new Error("perf_queue_corrupt");
        }
        this.state = {
          ...value,
          hourlyBytes:
            value.hourlyBytes && typeof value.hourlyBytes === "object"
              ? pruneHourlyBytes(value.hourlyBytes)
              : {},
        };
      } catch {
        this.state.droppedRanges = [{ from: 1, through: 1, reason: "corruption" }];
        this.state.nextSeq = 2;
      }
    }
    this.persist();
  }

  snapshot(): PerfQueueState {
    const raw = localStorage.getItem(this.key);
    if (raw) {
      try {
        this.state = JSON.parse(raw) as PerfQueueState;
      } catch {
        // Keep last valid in-memory state.
      }
    }
    return structuredClone(this.state);
  }

  private persist(): void {
    localStorage.setItem(this.key, JSON.stringify(this.state));
  }

  private reloadFromStorage(): void {
    const raw = localStorage.getItem(this.key);
    if (raw) {
      try {
        this.state = JSON.parse(raw) as PerfQueueState;
      } catch {
        // Keep last valid state.
      }
    }
  }

  private async locked<T>(work: () => T): Promise<T> {
    const run = () => {
      this.reloadFromStorage();
      return work();
    };
    if (typeof navigator !== "undefined" && navigator.locks) {
      return navigator.locks.request(this.key, run);
    }
    return run();
  }

  enqueue(record: QualityPerfRecordInput): Promise<boolean> {
    return this.locked(() => {
      const next = structuredClone(this.state);
      const nowMs = Date.now();
      next.hourlyBytes = pruneHourlyBytes(next.hourlyBytes, nowMs);

      const candidate = { ...record, seq: next.nextSeq } as QualityPerfRecord;
      const candidateBytes = perfTextEncoder.encode(
        JSON.stringify(candidate),
      ).length;
      const rolling24h = sumRolling24hBytes(next.hourlyBytes);

      // Soft cap 256 KiB / 24h drops terminal_output_paint; hard cap 320 KiB / 24h caps high-priority jank/stages.
      if (
        record.kind === "terminal_output_paint" &&
        rolling24h + candidateBytes > QUALITY_PERF_LIMITS.dailySourceSoftBytes
      ) {
        return false;
      }
      if (
        rolling24h + candidateBytes >
        QUALITY_PERF_LIMITS.dailySourceHardBytes
      ) {
        return false;
      }

      next.nextSeq += 1;
      next.records.push(candidate);
      const bucket = utcHourBucket(nowMs);
      next.hourlyBytes[bucket] = (next.hourlyBytes[bucket] ?? 0) + candidateBytes;

      while (
        perfTextEncoder.encode(JSON.stringify(next)).length >
        QUALITY_PERF_LIMITS.queueBytes
      ) {
        const removed = next.records.shift();
        if (!removed) break;
        const range = next.droppedRanges.at(-1);
        if (range?.reason === "overflow" && range.through + 1 === removed.seq) {
          range.through = removed.seq;
        } else {
          next.droppedRanges.push({
            from: removed.seq,
            through: removed.seq,
            reason: "overflow",
          });
        }
      }

      localStorage.setItem(this.key, JSON.stringify(next));
      this.state = next;
      return true;
    });
  }

  acknowledge(ack: number, sentThrough: number): Promise<void> {
    return this.locked(() => {
      if (
        !Number.isSafeInteger(ack) ||
        ack < 0 ||
        ack > Math.max(sentThrough, this.state.nextSeq - 1)
      ) {
        throw new Error("invalid_ack");
      }
      const next = structuredClone(this.state);
      next.records = next.records.filter((r) => r.seq > ack);
      next.droppedRanges = next.droppedRanges
        .filter((r) => r.through > ack)
        .map((r) => ({ ...r, from: Math.max(r.from, ack + 1) }));
      localStorage.setItem(this.key, JSON.stringify(next));
      this.state = next;
    });
  }

  dropRejectedTerminals(
    terminalSessionIds: string[],
    fallbackBatchSeqs: number[] = [],
  ): Promise<number> {
    return this.locked(() => {
      const next = structuredClone(this.state);
      if (terminalSessionIds.length > 0) {
        const rejected = new Set(terminalSessionIds);
        const kept: QualityPerfRecord[] = [];
        const droppedSeqs: number[] = [];
        for (const rec of next.records) {
          if (rec.terminalSessionId && rejected.has(rec.terminalSessionId)) {
            droppedSeqs.push(rec.seq);
          } else {
            kept.push(rec);
          }
        }
        if (!droppedSeqs.length) return 0;
        next.records = kept;
        for (const seq of droppedSeqs) {
          next.droppedRanges.push({ from: seq, through: seq, reason: "rejected" });
        }
        next.droppedRanges = mergeRanges(next.droppedRanges);
        localStorage.setItem(this.key, JSON.stringify(next));
        this.state = next;
        return droppedSeqs.length;
      }
      const batchSeqs = new Set(fallbackBatchSeqs);
      const kept = next.records.filter(
        (r) => !(r.terminalSessionId && batchSeqs.has(r.seq)),
      );
      const removed = next.records.length - kept.length;
      if (!removed) return 0;
      next.streamId = crypto.randomUUID();
      next.records = kept.map(
        (rec, idx) => ({ ...rec, seq: idx + 1 }) as QualityPerfRecord,
      );
      next.droppedRanges = [];
      next.nextSeq = next.records.length + 1;
      localStorage.setItem(this.key, JSON.stringify(next));
      this.state = next;
      return removed;
    });
  }

  pause(reason: string): Promise<void> {
    return this.locked(() => {
      this.state.pausedReason = reason;
      this.persist();
    });
  }

  resume(): Promise<void> {
    return this.locked(() => {
      if (this.state.pausedReason) {
        delete this.state.pausedReason;
        this.persist();
      }
    });
  }
}
