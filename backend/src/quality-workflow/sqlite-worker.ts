import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import type { QualityLatencyBaselinesResponse, QualityLatencyBucket } from "@runweave/shared/quality-workflow";
import { QualityDatabase, QualityError } from "./database";
import { QualityPerfDatabase, type PerfDatabaseLimits } from "./perf-database";
import type { QualityCommand } from "./store";

if (!parentPort) throw new Error("quality_worker_requires_parent");
const port = parentPort;
const input = workerData as {
  file: string;
  backendId: string;
  maxBytes?: number;
  retentionDays?: number;
  perfLimits?: PerfDatabaseLimits;
};
const database = new QualityDatabase(input.file, input.backendId, input.maxBytes, input.retentionDays);
const perfFile = path.join(path.dirname(input.file), "perf-telemetry.sqlite");
const perfDatabase = new QualityPerfDatabase(perfFile, input.backendId, input.perfLimits);

function mergeLatencyBaselines(): QualityLatencyBaselinesResponse {
  const base = database.latencyBaselines();
  const sendStages = database.terminalSendStageStats();
  const recoverStages = perfDatabase.connectionRecoverStageStats();
  const paintBuckets = perfDatabase.paintLatencyBuckets();
  const jankSummaries = perfDatabase.jankSummaries();

  const mergedBaseBuckets: QualityLatencyBucket[] = base.buckets.map((bucket) => {
    const key = [
      bucket.client,
      bucket.appVersion,
      bucket.buildId,
      bucket.sourceRevision,
      bucket.sourceState,
    ].join("|");
    if (bucket.action === "connection_recover") {
      const stages = recoverStages.get(key);
      return stages ? { ...bucket, stages } : bucket;
    }
    if (bucket.action === "terminal_send") {
      const stages = sendStages.get(key);
      return stages ? { ...bucket, stages } : bucket;
    }
    return bucket;
  });

  const buckets = [...mergedBaseBuckets, ...paintBuckets]
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt) || b.firstAt.localeCompare(a.firstAt))
    .slice(0, 250);

  return {
    schemaVersion: 1,
    backendId: base.backendId,
    buckets,
    jankSummaries,
  };
}

port.on("message", ({ id, command }: { id: number; command: QualityCommand }) => {
  try {
    let result: unknown;
    switch (command.op) {
      case "ready": result = true; break;
      case "ingest": result = database.ingest(command.batch, command.projects, command.checkpoint); break;
      case "ingestPerf": result = perfDatabase.ingest(command.batch); break;
      case "events": result = database.events(command.cursor, command.limit); break;
      case "context": result = database.context(command.request); break;
      case "coverage": result = database.coverage(); break;
      case "ledger": result = database.ledger(command.issueId); break;
      case "latencyBaselines": result = mergeLatencyBaselines(); break;
      case "latencyWindowComparison":
        result = [
          ...database.latencyWindowComparison(command.recentSinceIso, command.baselineSinceIso),
          ...perfDatabase.paintWindowComparison(command.recentSinceIso, command.baselineSinceIso),
        ];
        break;
      case "eventsByIds": result = database.eventsByIds(command.ids); break;
      case "resolveKnownTerminals": result = database.resolveKnownTerminals(command.ids); break;
      case "recordKnownTerminals": database.recordKnownTerminals(command.entries); result = true; break;
      case "commit": result = database.commit(command.request); break;
      case "offsets": result = database.offsets(); break;
      case "close":
        try { database.close(); } finally { perfDatabase.close(); }
        result = true;
        break;
    }
    port.postMessage({ id, result });
    if (command.op === "close") port.close();
  } catch (error) {
    port.postMessage({
      id,
      error: error instanceof QualityError
        ? { status: error.status, code: error.code, details: error.details }
        : { status: 503, code: "quality_store_unavailable" },
    });
  }
});
