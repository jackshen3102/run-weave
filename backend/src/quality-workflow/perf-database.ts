import Database from "better-sqlite3";
import { mkdirSync, chmodSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  QUALITY_PERF_LIMITS,
  qualityCanonical,
  type QualityLatencyBucket,
  type QualityLatencyStageStats,
  type QualityPerfBatch,
  type QualityPerfRecord,
  type QualityRange,
  type QualityReceipt,
  type QualityRenderJankSummary,
} from "@runweave/shared/quality-workflow";
import { QualityError } from "./database";
import {
  queryConnectionRecoverStageStats,
  queryJankSummaries,
  queryPaintLatencyBuckets,
  queryPaintWindowComparison,
} from "./perf-aggregations";

export interface PerfDatabaseLimits {
  maxBytes?: number;
  recordsMaxBytes?: number;
  fingerprintsMaxBytes?: number;
  fingerprintRetentionHours?: number;
  retentionDays?: number;
}

interface StreamRow {
  sourceId: string;
  streamId: string;
  client: "desktop" | "web" | "ios";
  ackThrough: number;
  lastReceivedAt: string;
  droppedRanges: string;
}

function mergeRanges(ranges: QualityRange[]): QualityRange[] {
  const merged: QualityRange[] = [];
  for (const item of [...ranges].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && item.from <= last.through + 1 && item.reason === last.reason) {
      last.through = Math.max(last.through, item.through);
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

export class QualityPerfDatabase {
  private db: Database.Database;
  private readonly maxBytes: number;
  private readonly recordsMaxBytes: number;
  private readonly fingerprintsMaxBytes: number;
  private readonly fingerprintRetentionHours: number;
  private readonly retentionDays: number;

  constructor(
    file: string,
    private readonly backendId: string,
    limits: PerfDatabaseLimits = {},
  ) {
    this.maxBytes = limits.maxBytes ?? QUALITY_PERF_LIMITS.storageBytes;
    this.recordsMaxBytes =
      limits.recordsMaxBytes ?? QUALITY_PERF_LIMITS.recordsBudgetBytes;
    this.fingerprintsMaxBytes =
      limits.fingerprintsMaxBytes ??
      QUALITY_PERF_LIMITS.fingerprintsBudgetBytes;
    this.fingerprintRetentionHours =
      limits.fingerprintRetentionHours ??
      QUALITY_PERF_LIMITS.fingerprintRetentionHours;
    this.retentionDays =
      limits.retentionDays ?? QUALITY_PERF_LIMITS.retentionDays;

    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new Database(file);
    chmodSync(file, 0o600);
    const version = this.db.pragma("user_version", { simple: true });
    if (version !== 0 && version !== 1) {
      this.db.close();
      throw new QualityError(503, "unsupported_perf_telemetry_schema");
    }
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = FULL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS perf_meta (
        id INTEGER PRIMARY KEY CHECK(id=1),
        backendId TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS perf_streams (
        sourceId TEXT NOT NULL,
        streamId TEXT NOT NULL,
        client TEXT NOT NULL,
        ackThrough INTEGER NOT NULL,
        lastReceivedAt TEXT NOT NULL,
        droppedRanges TEXT NOT NULL,
        PRIMARY KEY(sourceId, streamId)
      );
      CREATE TABLE IF NOT EXISTS perf_fingerprints (
        key TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        at TEXT NOT NULL,
        bytes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS perf_fingerprints_at ON perf_fingerprints(at);
      CREATE TABLE IF NOT EXISTS perf_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sourceId TEXT NOT NULL,
        streamId TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        client TEXT NOT NULL,
        appVersion TEXT NOT NULL,
        buildId TEXT NOT NULL,
        sourceRevision TEXT NOT NULL,
        sourceState TEXT NOT NULL,
        at TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        body TEXT NOT NULL,
        UNIQUE(sourceId, streamId, seq)
      );
      CREATE INDEX IF NOT EXISTS perf_records_kind_at ON perf_records(kind, at);
      CREATE INDEX IF NOT EXISTS perf_records_bucket ON perf_records(kind, client, appVersion, buildId, sourceRevision, sourceState, at);
    `);
    this.db.pragma("user_version = 1");

    const meta = this.db
      .prepare("SELECT backendId FROM perf_meta WHERE id=1")
      .get() as { backendId: string } | undefined;
    if (!meta) {
      this.db
        .prepare("INSERT INTO perf_meta(id, backendId) VALUES(1, ?)")
        .run(backendId);
    } else if (meta.backendId !== backendId) {
      this.db.close();
      throw new QualityError(409, "backend_mismatch");
    }
  }

  private receivedSequences(
    sourceId: string,
    streamId: string,
    after: number,
  ): number[] {
    const prefix = `${sourceId}:${streamId}:`;
    return (
      this.db
        .prepare(
          "SELECT cast(substr(key, ?) AS INTEGER) AS seq FROM perf_fingerprints WHERE key>=? AND key<? AND cast(substr(key, ?) AS INTEGER)>? ORDER BY seq",
        )
        .all(
          prefix.length + 1,
          prefix,
          `${prefix}\uffff`,
          prefix.length + 1,
          after,
        ) as { seq: number }[]
    ).map((row) => row.seq);
  }

  private currentSizes() {
    const row = this.db
      .prepare(
        `SELECT
          (SELECT coalesce(sum(bytes), 0) FROM perf_records) AS recordsBytes,
          (SELECT coalesce(sum(bytes), 0) FROM perf_fingerprints) AS fingerprintsBytes,
          (SELECT coalesce(sum(length(sourceId)+length(streamId)+length(client)+length(lastReceivedAt)+length(droppedRanges)+16), 0) FROM perf_streams) AS streamsBytes`,
      )
      .get() as {
      recordsBytes: number;
      fingerprintsBytes: number;
      streamsBytes: number;
    };
    return {
      ...row,
      totalBytes: row.recordsBytes + row.fingerprintsBytes + row.streamsBytes,
    };
  }

  stats() {
    const sizes = this.currentSizes();
    const counts = this.db
      .prepare(
        `SELECT
          (SELECT count(*) FROM perf_records) AS recordCount,
          (SELECT count(*) FROM perf_fingerprints) AS fingerprintCount,
          (SELECT count(*) FROM perf_streams) AS streamCount`,
      )
      .get() as {
      recordCount: number;
      fingerprintCount: number;
      streamCount: number;
    };
    return { ...sizes, ...counts };
  }

  ingest(batch: QualityPerfBatch): QualityReceipt {
    return this.db.transaction(() => {
      const receivedAt = new Date().toISOString();
      const existingStream = this.db
        .prepare(
          "SELECT sourceId, streamId, client, ackThrough, lastReceivedAt, droppedRanges FROM perf_streams WHERE sourceId=? AND streamId=?",
        )
        .get(batch.sourceId, batch.streamId) as StreamRow | undefined;

      if (!existingStream) {
        const streamCount = (
          this.db
            .prepare("SELECT count(*) AS n FROM perf_streams")
            .get() as { n: number }
        ).n;
        if (streamCount >= 1000) {
          throw new QualityError(503, "source_capacity_reached");
        }
      } else if (existingStream.client !== batch.client) {
        throw new QualityError(409, "source_conflict");
      }

      const stream = existingStream
        ? {
            sourceId: existingStream.sourceId,
            streamId: existingStream.streamId,
            client: existingStream.client,
            ackThrough: existingStream.ackThrough,
            lastReceivedAt: existingStream.lastReceivedAt,
            droppedRanges: JSON.parse(
              existingStream.droppedRanges,
            ) as QualityRange[],
          }
        : {
            sourceId: batch.sourceId,
            streamId: batch.streamId,
            client: batch.client,
            ackThrough: 0,
            lastReceivedAt: receivedAt,
            droppedRanges: [] as QualityRange[],
          };

      let duplicateCount = 0;
      const unique = new Map<number, QualityPerfRecord>();
      for (const record of batch.records) {
        const prior = unique.get(record.seq);
        if (prior && qualityCanonical(prior) !== qualityCanonical(record)) {
          throw new QualityError(409, "sequence_conflict");
        }
        if (prior) {
          duplicateCount += 1;
          continue;
        }
        unique.set(record.seq, record);
      }

      const incoming: {
        record: QualityPerfRecord;
        key: string;
        hash: string;
        body: string;
        recordBytes: number;
        fpBytes: number;
      }[] = [];

      const findFingerprint = this.db.prepare(
        "SELECT hash FROM perf_fingerprints WHERE key=?",
      );

      for (const record of unique.values()) {
        const hash = createHash("sha256")
          .update(qualityCanonical(record))
          .digest("hex");
        const key = `${batch.sourceId}:${batch.streamId}:${record.seq}`;
        const existingFp = findFingerprint.get(key) as
          | { hash: string }
          | undefined;
        if (existingFp) {
          if (existingFp.hash !== hash) {
            throw new QualityError(409, "sequence_conflict");
          }
          duplicateCount += 1;
          continue;
        }
        if (
          record.seq <= stream.ackThrough ||
          stream.droppedRanges.some(
            (r) => r.from <= record.seq && r.through >= record.seq,
          )
        ) {
          throw new QualityError(409, "sequence_dropped");
        }
        const body = JSON.stringify(record);
        const recordBytes =
          Buffer.byteLength(body) +
          Buffer.byteLength(batch.sourceId) +
          Buffer.byteLength(batch.streamId) +
          Buffer.byteLength(record.kind) +
          Buffer.byteLength(batch.client) +
          Buffer.byteLength(record.appVersion) +
          Buffer.byteLength(record.buildId) +
          Buffer.byteLength(record.sourceRevision) +
          Buffer.byteLength(record.sourceState) +
          Buffer.byteLength(record.at) +
          24;
        const fpBytes =
          Buffer.byteLength(key) + hash.length + receivedAt.length;
        incoming.push({ record, key, hash, body, recordBytes, fpBytes });
      }

      // Step 1: Duplicate-only retry fast-path always returns 200 idempotent receipt,
      // even when the database is completely full.
      if (
        incoming.length === 0 &&
        existingStream &&
        batch.droppedRanges.length === 0
      ) {
        this.db
          .prepare(
            "UPDATE perf_streams SET lastReceivedAt=? WHERE sourceId=? AND streamId=?",
          )
          .run(receivedAt, batch.sourceId, batch.streamId);
        return {
          ackThrough: stream.ackThrough,
          acceptedCount: 0,
          duplicateCount,
          receivedAt,
        };
      }

      const received = this.receivedSequences(
        batch.sourceId,
        batch.streamId,
        stream.ackThrough,
      );
      for (const range of batch.droppedRanges) {
        if (
          incoming.some(
            (item) =>
              item.record.seq >= range.from && item.record.seq <= range.through,
          )
        ) {
          throw new QualityError(409, "range_conflict");
        }
        let from = Math.max(range.from, stream.ackThrough + 1);
        for (const seq of received) {
          if (seq < from) continue;
          if (seq > range.through) break;
          if (seq > from) {
            stream.droppedRanges.push({ ...range, from, through: seq - 1 });
          }
          from = seq + 1;
        }
        if (from <= range.through) {
          stream.droppedRanges.push({ ...range, from });
        }
      }
      stream.droppedRanges = mergeRanges(stream.droppedRanges);

      // Step 2: Clean expired fingerprints & records, then reserve space for incoming batch.
      const nowMs = Date.now();
      const fpCutoff = new Date(
        nowMs - this.fingerprintRetentionHours * 3_600_000,
      ).toISOString();
      const recCutoff = new Date(
        nowMs - this.retentionDays * 86_400_000,
      ).toISOString();
      this.db
        .prepare("DELETE FROM perf_fingerprints WHERE at < ?")
        .run(fpCutoff);
      this.db.prepare("DELETE FROM perf_records WHERE at < ?").run(recCutoff);

      const incomingRecBytes = incoming.reduce(
        (sum, item) => sum + item.recordBytes,
        0,
      );
      const incomingFpBytes = incoming.reduce(
        (sum, item) => sum + item.fpBytes,
        0,
      );
      const droppedRangesJson = JSON.stringify(stream.droppedRanges);
      const newStreamDelta = existingStream
        ? Math.max(
            0,
            Buffer.byteLength(droppedRangesJson) -
              Buffer.byteLength(existingStream.droppedRanges),
          )
        : Buffer.byteLength(stream.sourceId) +
          Buffer.byteLength(stream.streamId) +
          Buffer.byteLength(stream.client) +
          Buffer.byteLength(receivedAt) +
          Buffer.byteLength(droppedRangesJson) +
          16;

      if (incoming.length > 0) {
        const sizes = this.currentSizes();
        if (sizes.fingerprintsBytes + incomingFpBytes > this.fingerprintsMaxBytes) {
          throw new QualityError(503, "perf_storage_busy");
        }

        let currentRecBytes = sizes.recordsBytes;
        let currentTotal =
          sizes.totalBytes +
          newStreamDelta +
          incomingFpBytes +
          incomingRecBytes;

        if (
          currentRecBytes + incomingRecBytes > this.recordsMaxBytes ||
          currentTotal > this.maxBytes
        ) {
          const oldestStmt = this.db.prepare(
            "SELECT id, bytes FROM perf_records ORDER BY id ASC LIMIT 256",
          );
          const deleteStmt = this.db.prepare(
            "DELETE FROM perf_records WHERE id=?",
          );
          while (
            currentRecBytes + incomingRecBytes > this.recordsMaxBytes ||
            currentTotal > this.maxBytes
          ) {
            const rows = oldestStmt.all() as { id: number; bytes: number }[];
            if (rows.length === 0) break;
            for (const row of rows) {
              deleteStmt.run(row.id);
              currentRecBytes -= row.bytes;
              currentTotal -= row.bytes;
              if (
                currentRecBytes + incomingRecBytes <= this.recordsMaxBytes &&
                currentTotal <= this.maxBytes
              ) {
                break;
              }
            }
          }
        }

        // Step 3: Strict hard-cap verification — rollback & return retryable 503 if still over budget.
        if (
          currentRecBytes + incomingRecBytes > this.recordsMaxBytes ||
          currentTotal > this.maxBytes
        ) {
          throw new QualityError(503, "perf_storage_busy");
        }
      }

      const insertRecord = this.db.prepare(
        `INSERT INTO perf_records(sourceId, streamId, seq, kind, client, appVersion, buildId, sourceRevision, sourceState, at, bytes, body)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFp = this.db.prepare(
        "INSERT INTO perf_fingerprints(key, hash, at, bytes) VALUES(?, ?, ?, ?)",
      );

      for (const item of incoming) {
        insertRecord.run(
          batch.sourceId,
          batch.streamId,
          item.record.seq,
          item.record.kind,
          batch.client,
          item.record.appVersion,
          item.record.buildId,
          item.record.sourceRevision,
          item.record.sourceState,
          item.record.at,
          item.recordBytes,
          item.body,
        );
        insertFp.run(item.key, item.hash, receivedAt, item.fpBytes);
      }

      const seqs = [
        ...received,
        ...incoming.map((item) => item.record.seq),
      ].sort((a, b) => a - b);
      let changed = true;
      while (changed) {
        changed = false;
        const gap = stream.droppedRanges.find(
          (r) => r.from <= stream.ackThrough + 1 && r.through > stream.ackThrough,
        );
        if (gap) {
          stream.ackThrough = gap.through;
          changed = true;
        }
        for (const seq of seqs) {
          if (seq <= stream.ackThrough) continue;
          if (seq !== stream.ackThrough + 1) break;
          stream.ackThrough = seq;
          changed = true;
        }
      }

      this.db
        .prepare(
          `INSERT INTO perf_streams(sourceId, streamId, client, ackThrough, lastReceivedAt, droppedRanges)
           VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(sourceId, streamId) DO UPDATE SET
             ackThrough=excluded.ackThrough,
             lastReceivedAt=excluded.lastReceivedAt,
             droppedRanges=excluded.droppedRanges`,
        )
        .run(
          stream.sourceId,
          stream.streamId,
          stream.client,
          stream.ackThrough,
          receivedAt,
          droppedRangesJson,
        );

      return {
        ackThrough: stream.ackThrough,
        acceptedCount: incoming.length,
        duplicateCount,
        receivedAt,
      };
    })();
  }

  paintLatencyBuckets(): QualityLatencyBucket[] {
    return queryPaintLatencyBuckets(this.db);
  }

  connectionRecoverStageStats(): Map<
    string,
    Record<string, QualityLatencyStageStats>
  > {
    return queryConnectionRecoverStageStats(this.db);
  }

  jankSummaries(nowMs = Date.now()): QualityRenderJankSummary[] {
    return queryJankSummaries(this.db, nowMs);
  }

  paintWindowComparison(recentSinceIso: string, baselineSinceIso: string) {
    return queryPaintWindowComparison(
      this.db,
      recentSinceIso,
      baselineSinceIso,
    );
  }

  close() {
    this.db.close();
  }
}
