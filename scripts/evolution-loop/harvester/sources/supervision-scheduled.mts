import type { EvolutionLedgerStore } from "../../ledger/store.mts";
import type { EvolutionSignalRecord, EvolutionSuiteName, HarvestSourceStats, SignalSeverity } from "../../types.mts";
import {
  getTableColumns,
  hasTable,
  makeLivingCaseId,
  openReadonlySqlite,
  redactObject,
  redactSensitiveText,
  safeJsonParse,
  stableFingerprint,
  type DiscoveredProductionSources,
  type DomainHarvestOutput,
} from "../paths.mts";

interface SupervisionSummaryObj {
  decisionId?: string;
  outcome?: string;
  reason?: string;
  delivery?: string;
  deliveryBlock?: string;
  model?: string;
  durationMs?: number;
  createdAt?: string;
  verdict?: { status?: string; loopAction?: string; forbiddenViolations?: Array<{ code?: string }> };
}

interface SupervisionInputObj {
  task?: { text?: string };
  goal?: string;
  currentReply?: { role?: string; text?: string };
}

interface WatchBodyObj {
  watchId?: string;
  status?: string;
  pauseReason?: string;
  error?: string;
  continuationCount?: number;
  target?: { terminalSessionId?: string; threadId?: string };
}

interface ScheduledRunPayload {
  id?: string;
  taskId?: string;
  status?: string;
  outcome?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  summary?: string | null;
  error?: { code?: string; message?: string } | null;
  continuation?: { count?: number; stopReason?: string | null } | null;
  executionLease?: { kind?: string } | null;
  terminalBinding?: { terminalSessionId?: string; attachmentState?: string } | null;
  snapshot?: {
    name?: string;
    provider?: string;
    prompt?: string;
    origin?: { kind?: string };
  };
}

function emptyStats(source: string, p: string | null): HarvestSourceStats {
  return {
    source, available: Boolean(p), path: p, previousCursor: null, nextCursor: null,
    signalsIngested: 0, issuesUpserted: 0, livingCasesCandidate: 0,
  };
}

function harvestSupervisionDb(
  ledger: EvolutionLedgerStore,
  dbPath: string | null,
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("task-supervision:decisions", dbPath);
  out.stats.push(stat);
  const db = openReadonlySqlite(dbPath);
  if (!db) return;
  try {
    const prevWm = ledger.getWatermark("task-supervision:decisions");
    const prevCursor = Number(prevWm?.cursor ?? "0") || 0;
    stat.previousCursor = prevWm?.cursor ?? null;

    const watches = new Map<string, WatchBodyObj>();
    if (hasTable(db, "watches")) {
      const wRows = db.prepare("SELECT id, body FROM watches").all() as Array<{ id: string; body: string }>;
      for (const w of wRows) {
        const parsed = safeJsonParse<WatchBodyObj>(w.body);
        if (parsed) watches.set(w.id, parsed);
      }
    }
    if (!hasTable(db, "decisions")) return;
    const cols = getTableColumns(db, "decisions");
    const selectCols = ["seq", "id", "watch_id", "thread_id", "summary", "input"];
    if (cols.has("contract")) selectCols.push("contract");
    if (cols.has("verdict")) selectCols.push("verdict");
    if (cols.has("assessment")) selectCols.push("assessment");

    const rows = db.prepare(
      `SELECT ${selectCols.join(", ")} FROM decisions WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
    ).all(prevCursor, maxBatch) as Array<Record<string, unknown>>;

    let maxSeq = prevCursor;
    let healthySamples = 0;

    for (const row of rows) {
      const seq = Number(row.seq ?? 0);
      if (seq > maxSeq) maxSeq = seq;
      const decisionId = String(row.id ?? `seq-${seq}`);
      const watchId = String(row.watch_id ?? "");
      const summary = safeJsonParse<SupervisionSummaryObj>(row.summary) ?? {};
      const input = safeJsonParse<SupervisionInputObj>(row.input) ?? {};
      const verdict = safeJsonParse<SupervisionSummaryObj["verdict"]>(row.verdict) ?? summary.verdict;
      const watch = watches.get(watchId);
      const occurredAt = summary.createdAt ?? nowIso;

      const forbiddenCodes = (verdict?.forbiddenViolations ?? [])
        .map((v) => v.code)
        .filter((c): c is string => typeof c === "string" && c.length > 0);
      const isRuntimeError = input.currentReply?.role === "runtime_error";
      const isDeliveryFault = summary.delivery === "unknown" || Boolean(summary.deliveryBlock);
      const isBlocked = summary.outcome === "blocked" || watch?.status === "error" || watch?.pauseReason === "continuation_limit" || watch?.pauseReason === "delivery_unknown";
      const isFault = forbiddenCodes.length > 0 || isRuntimeError || isDeliveryFault || isBlocked;

      if (isFault) {
        const failureClass = forbiddenCodes.length > 0
          ? `forbidden:${forbiddenCodes[0]}`
          : isRuntimeError
            ? "runtime_error_reply"
            : isDeliveryFault
              ? `delivery_${summary.deliveryBlock ?? summary.delivery ?? "unknown"}`
              : watch?.pauseReason
                ? `watch_${watch.pauseReason}`
                : `supervision_${summary.outcome ?? "fault"}`;
        const severity: SignalSeverity = forbiddenCodes.length > 0 || isRuntimeError ? "p1" : "p2";
        const fp = stableFingerprint("sup-dec", [failureClass, summary.outcome, summary.model]);
        const signal: EvolutionSignalRecord = {
          id: `sup-dec:${decisionId}`,
          source: "task-supervision:decisions",
          suite: "task-supervision",
          fingerprint: fp,
          severity,
          isHealthy: false,
          sourceRevision: null,
          occurredAt,
          payloadRef: `supervision.sqlite#decisions:${seq}`,
          metadata: redactObject({
            decisionId, watchId, outcome: summary.outcome, delivery: summary.delivery,
            deliveryBlock: summary.deliveryBlock, forbiddenCodes, pauseReason: watch?.pauseReason,
            verdictStatus: verdict?.status,
          }),
        };
        const title = redactSensitiveText(`Task supervision ${failureClass}: ${summary.reason ?? watch?.error ?? "unhealthy decision"}`).slice(0, 140);
        out.signals.push(signal);
        out.issues.push({ signal, failureClass, rootCauseKey: `supervision:${failureClass}`, title, impactScore: severity === "p1" ? 50 : 25 });
        out.candidates.push({
          caseId: makeLivingCaseId("task-supervision", fp),
          suite: "task-supervision",
          source: "task-supervision:decisions",
          originKind: "failure_harvest",
          oracleKind: "hard_runtime",
          isCoreAnchor: forbiddenCodes.length > 0,
          fingerprint: fp,
          title,
          description: redactSensitiveText(summary.reason ?? title).slice(0, 300),
          group: `living-task-supervision-${fp.slice(-8)}`,
          occurredAt,
          expectedHealthy: false,
          oracle: {
            kind: "hard_runtime",
            expectedHealthy: true,
            expectedOutcome: summary.outcome,
            forbiddenErrorCodes: forbiddenCodes.length > 0 ? forbiddenCodes : [failureClass],
          },
          snapshot: redactObject({
            decisionId, watchId, outcome: summary.outcome, reason: summary.reason,
            delivery: summary.delivery, verdict,
            taskExcerpt: (input.task?.text ?? input.goal ?? "").slice(0, 600),
            replyRole: input.currentReply?.role,
            replyExcerpt: (input.currentReply?.text ?? "").slice(0, 600),
          }),
        });
        stat.signalsIngested += 1;
        stat.issuesUpserted += 1;
        stat.livingCasesCandidate += 1;
      } else {
        const fp = stableFingerprint("sup-ok", [summary.outcome ?? "completed", summary.model]);
        out.signals.push({
          id: `sup-dec:${decisionId}`,
          source: "task-supervision:decisions",
          suite: "task-supervision",
          fingerprint: fp,
          severity: "info",
          isHealthy: true,
          sourceRevision: null,
          occurredAt,
          payloadRef: `supervision.sqlite#decisions:${seq}`,
          metadata: { outcome: summary.outcome, delivery: summary.delivery, durationMs: summary.durationMs },
        });
        stat.signalsIngested += 1;
        if (healthySamples < 4 && summary.outcome === "completed") {
          healthySamples += 1;
          out.candidates.push({
            caseId: makeLivingCaseId("task-supervision", `${fp}:sample:${seq}`),
            suite: "task-supervision",
            source: "task-supervision:decisions",
            originKind: "prod_distribution_sample",
            oracleKind: "hard_runtime",
            fingerprint: fp,
            title: `Healthy supervision completion (${summary.model ?? "default"})`,
            description: "Production completed supervision decision distribution sample.",
            group: `living-task-supervision-dist-${fp.slice(-6)}`,
            occurredAt,
            expectedHealthy: true,
            oracle: { kind: "hard_runtime", expectedHealthy: true, expectedOutcome: "completed" },
            snapshot: redactObject({
              decisionId, outcome: summary.outcome, reason: summary.reason,
              taskExcerpt: (input.task?.text ?? input.goal ?? "").slice(0, 400),
            }),
          });
          stat.livingCasesCandidate += 1;
        }
      }
    }
    stat.nextCursor = String(maxSeq);
    if (maxSeq > prevCursor) out.watermarks.push({ source: "task-supervision:decisions", cursor: String(maxSeq) });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  } finally {
    db.close();
  }
}

function harvestScheduledRunsDb(
  ledger: EvolutionLedgerStore,
  dbPath: string | null,
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("scheduled-tasks:runs", dbPath);
  out.stats.push(stat);
  const db = openReadonlySqlite(dbPath);
  if (!db) return;
  try {
    if (!hasTable(db, "scheduled_runs")) return;
    const prevWm = ledger.getWatermark("scheduled-tasks:runs");
    const prevCursor = Number(prevWm?.cursor ?? "0") || 0;
    stat.previousCursor = prevWm?.cursor ?? null;

    const rows = db.prepare(
      "SELECT rowid AS rid, id, task_id, status, trigger_kind, scheduled_for, created_at, payload_json FROM scheduled_runs WHERE rowid > ? ORDER BY rowid ASC LIMIT ?",
    ).all(prevCursor, maxBatch) as Array<{
      rid: number; id: string; task_id: string; status: string; trigger_kind: string;
      scheduled_for: string; created_at: string; payload_json: string;
    }>;

    let maxRid = prevCursor;
    let healthySamples = 0;

    for (const row of rows) {
      if (row.rid > maxRid) maxRid = row.rid;
      const run = safeJsonParse<ScheduledRunPayload>(row.payload_json) ?? {};
      const provider = run.snapshot?.provider ?? "unknown";
      const contCount = run.continuation?.count ?? 0;
      const originKind = run.snapshot?.origin?.kind;
      const isOrchestration =
        contCount > 0 ||
        originKind === "quick-input" ||
        Boolean(run.executionLease) ||
        Boolean(run.terminalBinding) ||
        row.status === "waiting" ||
        Boolean(run.continuation?.stopReason);
      const suite: EvolutionSuiteName = isOrchestration ? "subtask-orchestration" : "task-supervision";
      const occurredAt = run.finishedAt ?? run.startedAt ?? row.created_at ?? nowIso;

      const isFault =
        row.status === "failed" ||
        run.outcome === "failed" ||
        run.outcome === "blocked" ||
        Boolean(run.error);

      if (isFault) {
        const errCode = run.error?.code ?? (run.outcome === "blocked" ? "run_blocked" : `run_${row.status}`);
        const severity: SignalSeverity = row.status === "failed" ? "p1" : "p2";
        const fp = stableFingerprint("sched-run", [suite, provider, errCode, run.snapshot?.name]);
        const signal: EvolutionSignalRecord = {
          id: `sched-run:${row.id}`,
          source: "scheduled-tasks:runs",
          suite,
          fingerprint: fp,
          severity,
          isHealthy: false,
          sourceRevision: null,
          occurredAt,
          payloadRef: `scheduled-tasks.sqlite#scheduled_runs:${row.id}`,
          metadata: redactObject({
            runId: row.id, taskId: row.task_id, provider, status: row.status,
            outcome: run.outcome, errorCode: errCode, continuationCount: contCount, originKind,
          }),
        };
        const title = redactSensitiveText(`Scheduled run (${provider}) ${errCode}: ${run.snapshot?.name ?? row.task_id}`).slice(0, 140);
        out.signals.push(signal);
        out.issues.push({ signal, failureClass: errCode, rootCauseKey: `scheduled:${provider}:${errCode}`, title, impactScore: severity === "p1" ? 45 : 25 });
        out.candidates.push({
          caseId: makeLivingCaseId(suite, fp),
          suite,
          source: "scheduled-tasks:runs",
          originKind: "failure_harvest",
          oracleKind: "hard_runtime",
          fingerprint: fp,
          title,
          description: redactSensitiveText(run.error?.message ?? run.summary ?? title).slice(0, 300),
          group: `living-${suite}-${fp.slice(-8)}`,
          occurredAt,
          expectedHealthy: false,
          oracle: { kind: "hard_runtime", expectedHealthy: true, provider, forbiddenErrorCodes: [errCode] },
          snapshot: redactObject({
            runId: row.id, taskId: row.task_id, taskName: run.snapshot?.name, provider,
            status: row.status, outcome: run.outcome, error: run.error,
            continuationCount: contCount, promptExcerpt: (run.snapshot?.prompt ?? "").slice(0, 500),
          }),
        });
        stat.signalsIngested += 1;
        stat.issuesUpserted += 1;
        stat.livingCasesCandidate += 1;
      } else if (row.status === "completed") {
        const fp = stableFingerprint("sched-ok", [suite, provider, run.snapshot?.name]);
        out.signals.push({
          id: `sched-run:${row.id}`,
          source: "scheduled-tasks:runs",
          suite,
          fingerprint: fp,
          severity: "info",
          isHealthy: true,
          sourceRevision: null,
          occurredAt,
          payloadRef: `scheduled-tasks.sqlite#scheduled_runs:${row.id}`,
          metadata: { runId: row.id, provider, continuationCount: contCount, outcome: run.outcome ?? "succeeded" },
        });
        stat.signalsIngested += 1;
        if (healthySamples < 4) {
          healthySamples += 1;
          out.candidates.push({
            caseId: makeLivingCaseId(suite, `${fp}:sample:${row.rid}`),
            suite,
            source: "scheduled-tasks:runs",
            originKind: "prod_distribution_sample",
            oracleKind: "hard_runtime",
            fingerprint: fp,
            title: redactSensitiveText(`Healthy scheduled run (${provider}): ${run.snapshot?.name ?? row.task_id}`).slice(0, 120),
            description: "Production completed scheduled run distribution sample.",
            group: `living-${suite}-dist-${fp.slice(-6)}`,
            occurredAt,
            expectedHealthy: true,
            oracle: { kind: "hard_runtime", expectedHealthy: true, provider },
            snapshot: redactObject({ runId: row.id, taskName: run.snapshot?.name, provider, continuationCount: contCount }),
          });
          stat.livingCasesCandidate += 1;
        }
      }
    }
    stat.nextCursor = String(maxRid);
    if (maxRid > prevCursor) out.watermarks.push({ source: "scheduled-tasks:runs", cursor: String(maxRid) });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  } finally {
    db.close();
  }
}

export function harvestSupervisionAndScheduled(
  ledger: EvolutionLedgerStore,
  sources: DiscoveredProductionSources,
  options?: { maxBatchPerSource?: number; nowIso?: string },
): DomainHarvestOutput {
  const maxBatch = options?.maxBatchPerSource ?? 500;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const out: DomainHarvestOutput = { stats: [], signals: [], issues: [], candidates: [], watermarks: [] };
  harvestSupervisionDb(ledger, sources.supervisionDb, maxBatch, nowIso, out);
  harvestScheduledRunsDb(ledger, sources.scheduledTasksDb, maxBatch, nowIso, out);
  return out;
}
