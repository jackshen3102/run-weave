import type Database from "better-sqlite3";
import {
  QUALITY_PERF_LIMITS,
  type QualityLatencyBucket,
  type QualityLatencyStageStats,
  type QualityPerfRecord,
  type QualityRenderJankSummary,
} from "@runweave/shared/quality-workflow";

export function summarizeMs(values: number[]): QualityLatencyStageStats | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return {
    count: n,
    p50Ms: sorted[Math.floor((n - 1) * 0.5)]!,
    p90Ms: sorted[Math.floor((n - 1) * 0.9)]!,
    maxMs: sorted[n - 1]!,
  };
}

export function queryPaintLatencyBuckets(
  db: Database.Database,
): QualityLatencyBucket[] {
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT id, client, appVersion, buildId, sourceRevision, sourceState, at, body
         FROM perf_records
         WHERE kind='terminal_output_paint'
         ORDER BY at ASC, id ASC`,
      )
      .all() as {
      id: number;
      client: "desktop" | "web" | "ios";
      appVersion: string;
      buildId: string;
      sourceRevision: string;
      sourceState: "clean" | "modified" | "unknown";
      at: string;
      body: string;
    }[];

    const grouped = new Map<
      string,
      {
        client: "desktop" | "web" | "ios";
        appVersion: string;
        buildId: string;
        sourceRevision: string;
        sourceState: "clean" | "modified" | "unknown";
        firstAt: string;
        lastAt: string;
        paintMs: number[];
        writeMs: number[];
        paintDelayMs: number[];
        recordIds: number[];
      }
    >();

    for (const row of rows) {
      let parsed: QualityPerfRecord;
      try {
        parsed = JSON.parse(row.body) as QualityPerfRecord;
      } catch {
        continue;
      }
      if (parsed.kind !== "terminal_output_paint") continue;
      const key = [
        row.client,
        row.appVersion,
        row.buildId,
        row.sourceRevision,
        row.sourceState,
      ].join("|");
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = {
          client: row.client,
          appVersion: row.appVersion,
          buildId: row.buildId,
          sourceRevision: row.sourceRevision,
          sourceState: row.sourceState,
          firstAt: row.at,
          lastAt: row.at,
          paintMs: [],
          writeMs: [],
          paintDelayMs: [],
          recordIds: [],
        };
        grouped.set(key, bucket);
      }
      if (row.at < bucket.firstAt) bucket.firstAt = row.at;
      if (row.at > bucket.lastAt) bucket.lastAt = row.at;
      bucket.paintMs.push(parsed.paintMs);
      bucket.writeMs.push(parsed.writeMs);
      bucket.paintDelayMs.push(Math.max(0, parsed.paintMs - parsed.writeMs));
      bucket.recordIds.push(row.id);
    }

    const buckets: QualityLatencyBucket[] = [];
    for (const item of grouped.values()) {
      const paintStats = summarizeMs(item.paintMs);
      if (!paintStats) continue;
      const writeStats = summarizeMs(item.writeMs);
      const paintDelayStats = summarizeMs(item.paintDelayMs);
      const stages: Record<string, QualityLatencyStageStats> = {};
      if (writeStats) stages.writeMs = writeStats;
      if (paintDelayStats) stages.paintDelayMs = paintDelayStats;

      buckets.push({
        client: item.client,
        action: "terminal_output_paint",
        appVersion: item.appVersion,
        buildId: item.buildId,
        sourceRevision: item.sourceRevision,
        sourceState: item.sourceState,
        firstAt: item.firstAt,
        lastAt: item.lastAt,
        count: paintStats.count,
        p50Ms: paintStats.p50Ms,
        p90Ms: paintStats.p90Ms,
        maxMs: paintStats.maxMs,
        sampleEvidenceIds: [],
        samplePerfRecordIds: item.recordIds.slice(-5),
        ...(Object.keys(stages).length ? { stages } : {}),
      });
    }

    return buckets
      .sort(
        (a, b) =>
          b.lastAt.localeCompare(a.lastAt) ||
          b.firstAt.localeCompare(a.firstAt),
      )
      .slice(0, 100);
  })();
}

export function queryConnectionRecoverStageStats(
  db: Database.Database,
): Map<string, Record<string, QualityLatencyStageStats>> {
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT client, appVersion, buildId, sourceRevision, sourceState, body
         FROM perf_records
         WHERE kind='connection_recover_stages'`,
      )
      .all() as {
      client: "desktop" | "web" | "ios";
      appVersion: string;
      buildId: string;
      sourceRevision: string;
      sourceState: "clean" | "modified" | "unknown";
      body: string;
    }[];

    const grouped = new Map<
      string,
      {
        ticketMs: number[];
        wsHandshakeMs: number[];
        snapshotRecoveryMs: number[];
        resumeRecoveryMs: number[];
      }
    >();

    for (const row of rows) {
      let parsed: QualityPerfRecord;
      try {
        parsed = JSON.parse(row.body) as QualityPerfRecord;
      } catch {
        continue;
      }
      if (parsed.kind !== "connection_recover_stages") continue;
      const key = [
        row.client,
        row.appVersion,
        row.buildId,
        row.sourceRevision,
        row.sourceState,
      ].join("|");
      let acc = grouped.get(key);
      if (!acc) {
        acc = {
          ticketMs: [],
          wsHandshakeMs: [],
          snapshotRecoveryMs: [],
          resumeRecoveryMs: [],
        };
        grouped.set(key, acc);
      }
      if (
        typeof parsed.ticketMs === "number" &&
        Number.isFinite(parsed.ticketMs) &&
        parsed.ticketMs >= 0
      ) {
        acc.ticketMs.push(parsed.ticketMs);
      }
      if (
        typeof parsed.wsHandshakeMs === "number" &&
        Number.isFinite(parsed.wsHandshakeMs) &&
        parsed.wsHandshakeMs >= 0
      ) {
        acc.wsHandshakeMs.push(parsed.wsHandshakeMs);
      }
      if (
        typeof parsed.recoveryMs === "number" &&
        Number.isFinite(parsed.recoveryMs) &&
        parsed.recoveryMs >= 0
      ) {
        if (parsed.recoveryMode === "snapshot") {
          acc.snapshotRecoveryMs.push(parsed.recoveryMs);
        } else if (parsed.recoveryMode === "resume") {
          acc.resumeRecoveryMs.push(parsed.recoveryMs);
        }
      }
    }

    const result = new Map<string, Record<string, QualityLatencyStageStats>>();
    for (const [key, acc] of grouped) {
      const stages: Record<string, QualityLatencyStageStats> = {};
      const ticket = summarizeMs(acc.ticketMs);
      const ws = summarizeMs(acc.wsHandshakeMs);
      const snap = summarizeMs(acc.snapshotRecoveryMs);
      const res = summarizeMs(acc.resumeRecoveryMs);
      if (ticket) stages.ticketMs = ticket;
      if (ws) stages.wsHandshakeMs = ws;
      if (snap) stages.snapshotRecoveryMs = snap;
      if (res) stages.resumeRecoveryMs = res;
      if (Object.keys(stages).length > 0) {
        result.set(key, stages);
      }
    }
    return result;
  })();
}

export function queryJankSummaries(
  db: Database.Database,
  nowMs = Date.now(),
): QualityRenderJankSummary[] {
  return db.transaction(() => {
    const sinceIso = new Date(nowMs - 24 * 3_600_000).toISOString();
    const rows = db
      .prepare(
        `SELECT id, client, appVersion, buildId, sourceRevision, sourceState, at, body
         FROM perf_records
         WHERE kind='terminal_render_jank' AND at >= ?
         ORDER BY at ASC, id ASC`,
      )
      .all(sinceIso) as {
      id: number;
      client: "desktop" | "web" | "ios";
      appVersion: string;
      buildId: string;
      sourceRevision: string;
      sourceState: "clean" | "modified" | "unknown";
      at: string;
      body: string;
    }[];

    const grouped = new Map<string, QualityRenderJankSummary>();
    for (const row of rows) {
      let parsed: QualityPerfRecord;
      try {
        parsed = JSON.parse(row.body) as QualityPerfRecord;
      } catch {
        continue;
      }
      if (parsed.kind !== "terminal_render_jank") continue;
      if (
        parsed.maxLongTaskMs < QUALITY_PERF_LIMITS.minJankDurationMs ||
        parsed.countInWindow < 1
      ) {
        continue;
      }
      const key = [
        row.client,
        row.appVersion,
        row.buildId,
        row.sourceRevision,
        row.sourceState,
      ].join("|");
      let summary = grouped.get(key);
      if (!summary) {
        summary = {
          client: row.client,
          appVersion: row.appVersion,
          buildId: row.buildId,
          sourceRevision: row.sourceRevision,
          sourceState: row.sourceState,
          count24h: 0,
          severe500Count24h: 0,
          maxMs24h: 0,
          firstAt: row.at,
          lastAt: row.at,
          samplePerfRecordIds: [],
        };
        grouped.set(key, summary);
      }
      summary.count24h += 1;
      if (parsed.maxLongTaskMs >= 500) {
        summary.severe500Count24h += 1;
      }
      if (parsed.maxLongTaskMs > summary.maxMs24h) {
        summary.maxMs24h = parsed.maxLongTaskMs;
      }
      if (row.at < summary.firstAt) summary.firstAt = row.at;
      if (row.at > summary.lastAt) summary.lastAt = row.at;
      summary.samplePerfRecordIds.push(row.id);
    }

    return [...grouped.values()]
      .map((item) => ({
        ...item,
        samplePerfRecordIds: item.samplePerfRecordIds.slice(-20),
      }))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      .slice(0, 100);
  })();
}

export function queryPaintWindowComparison(
  db: Database.Database,
  recentSinceIso: string,
  baselineSinceIso: string,
) {
  return db.transaction(() => {
    const rows = db
      .prepare(
        `SELECT client, at, body
         FROM perf_records
         WHERE kind='terminal_output_paint' AND at >= ?`,
      )
      .all(baselineSinceIso) as {
      client: "desktop" | "web" | "ios";
      at: string;
      body: string;
    }[];

    const grouped = new Map<
      "desktop" | "web" | "ios",
      { recent: number[]; baseline: number[] }
    >();
    for (const row of rows) {
      let parsed: QualityPerfRecord;
      try {
        parsed = JSON.parse(row.body) as QualityPerfRecord;
      } catch {
        continue;
      }
      if (parsed.kind !== "terminal_output_paint") continue;
      let bucket = grouped.get(row.client);
      if (!bucket) {
        bucket = { recent: [], baseline: [] };
        grouped.set(row.client, bucket);
      }
      if (row.at >= recentSinceIso) bucket.recent.push(parsed.paintMs);
      else bucket.baseline.push(parsed.paintMs);
    }

    return [...grouped.entries()].map(([client, item]) => ({
      client,
      action: "terminal_output_paint" as const,
      recent24h: summarizeMs(item.recent),
      priorBaseline: summarizeMs(item.baseline),
    }));
  })();
}
