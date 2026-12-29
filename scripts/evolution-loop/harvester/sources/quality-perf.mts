import fs from "node:fs";
import path from "node:path";
import type { EvolutionLedgerStore } from "../../ledger/store.mts";
import type { EvolutionSignalRecord, EvolutionSuiteName, HarvestSourceStats, SignalSeverity } from "../../types.mts";
import {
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

export interface QualityEventBody {
  action?: string; stage?: string; failureCode?: string; status?: number;
  elapsedMs?: number; sourceRevision?: string; at?: string; client?: string; message?: string;
  sourceId?: string; launchId?: string; buildId?: string;
}

// Normalize retained log projections from older backends without rewriting evidence.
export function readQualityEvent(body: string): QualityEventBody | null {
  const ev = safeJsonParse<QualityEventBody>(body);
  if (!ev || (typeof ev.status === "number" && ev.status >= 500)) return ev;
  if (ev.action === "desktop_incident" && ev.failureCode === "OBSERVER_GAP") return null;
  if (ev.action === "terminal_send" && (
    (ev.stage === "request_started" && ev.failureCode === "TERMINAL_INPUT_REQUESTED") ||
    (ev.stage === "confirmed" && ev.failureCode === "TERMINAL_INPUT_ACCEPTED")
  )) delete ev.failureCode;
  return ev;
}
interface QualityLedgerIssue {
  issueId?: string; groupKey?: string; firstAt?: string; lastAt?: string;
  status?: string; summary?: string; cause?: string; impact?: string; evidenceIds?: number[];
}
interface PerfBody {
  launchId?: string; operationId?: string;
  kind?: string; paintMs?: number; writeMs?: number; maxLongTaskMs?: number; recoveryMs?: number; wsHandshakeMs?: number;
}

const emptyStats = (source: string, p: string | null): HarvestSourceStats => ({
  source, available: Boolean(p), path: p, previousCursor: null, nextCursor: null,
  signalsIngested: 0, issuesUpserted: 0, livingCasesCandidate: 0,
});

function classifyEvidenceSuite(ev: QualityEventBody): EvolutionSuiteName {
  const code = (ev.failureCode ?? "").toLowerCase();
  if (
    code.includes("terminal_state") ||
    code.includes("stuck_terminal") ||
    (ev.action === "terminal_send" && (code.includes("state") || code.includes("stuck") || ev.stage === "unknown"))
  ) {
    return "terminal-state";
  }
  return "runtime-quality";
}

function classifyEvidenceSeverity(ev: QualityEventBody): SignalSeverity {
  const code = (ev.failureCode ?? "").toLowerCase();
  if (
    code.includes("event_loop.stalled") ||
    code.includes("crash") ||
    code.includes("fatal") ||
    ev.action === "desktop_incident" ||
    (typeof ev.status === "number" && ev.status >= 500)
  ) {
    return "p0";
  }
  return ev.action === "backend_incident" || ev.stage === "failed" || ev.stage === "rejected" ? "p1" : "p2";
}

function pushFaultRecord(
  out: DomainHarvestOutput,
  stat: HarvestSourceStats,
  p: {
    signal: EvolutionSignalRecord; failureClass: string; rootCauseKey: string; title: string;
    description: string; impactScore: number; oracle: Record<string, unknown>;
    snapshot: Record<string, unknown>; isCoreAnchor?: boolean;
  },
): void {
  out.signals.push(p.signal);
  out.issues.push({ signal: p.signal, failureClass: p.failureClass, rootCauseKey: p.rootCauseKey, title: p.title, impactScore: p.impactScore });
  out.candidates.push({
    caseId: makeLivingCaseId(p.signal.suite, p.signal.fingerprint), suite: p.signal.suite, source: p.signal.source,
    originKind: "failure_harvest", oracleKind: "hard_runtime", isCoreAnchor: Boolean(p.isCoreAnchor || p.signal.severity === "p0"),
    fingerprint: p.signal.fingerprint, title: p.title, description: p.description,
    group: `living-${p.signal.suite}-${p.signal.fingerprint.slice(-8)}`, occurredAt: p.signal.occurredAt,
    expectedHealthy: false, oracle: p.oracle, snapshot: redactObject(p.snapshot),
  });
  stat.signalsIngested += 1;
  stat.issuesUpserted += 1;
  stat.livingCasesCandidate += 1;
}

function harvestEvidenceDb(
  ledger: EvolutionLedgerStore,
  dbPath: string | null,
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("quality-workflow:evidence", dbPath);
  out.stats.push(stat);
  const db = openReadonlySqlite(dbPath);
  if (!db) return;
  try {
    const prevWm = ledger.getWatermark("quality-workflow:evidence");
    const prevCursor = Number(prevWm?.cursor ?? "0") || 0;
    stat.previousCursor = prevWm?.cursor ?? null;
    let maxReceiveId = prevCursor;
    let healthySamples = 0;

    if (hasTable(db, "events")) {
      const rows = db.prepare("SELECT receiveId, receivedAt, body FROM events WHERE receiveId > ? ORDER BY receiveId ASC LIMIT ?")
        .all(prevCursor, maxBatch) as Array<{ receiveId: number; receivedAt: string; body: string }>;
      for (const row of rows) {
        if (row.receiveId > maxReceiveId) maxReceiveId = row.receiveId;
        const ev = readQualityEvent(row.body);
        if (!ev) continue;
        const occurredAt = ev.at ?? row.receivedAt ?? nowIso;
        const isFault =
          ev.stage === "failed" || ev.stage === "rejected" || ev.stage === "unknown" ||
          ev.action === "backend_incident" || ev.action === "desktop_incident" ||
          Boolean(ev.failureCode) || (typeof ev.status === "number" && ev.status >= 500);

        if (isFault) {
          const suite = classifyEvidenceSuite(ev);
          const severity = classifyEvidenceSeverity(ev);
          const code = ev.failureCode ?? (ev.status ? `http_${ev.status}` : `${ev.action ?? "op"}_${ev.stage ?? "failed"}`);
          const fp = stableFingerprint("qw-ev", [suite, ev.action, code, ev.client]);
          pushFaultRecord(out, stat, {
            signal: {
              id: `qw-ev:${row.receiveId}`, source: "quality-workflow:evidence", suite, fingerprint: fp, severity,
              isHealthy: false, sourceRevision: ev.sourceRevision ?? null, occurredAt,
              payloadRef: `evidence.sqlite#events:${row.receiveId}`,
              metadata: redactObject({ action: ev.action, stage: ev.stage, failureCode: code, status: ev.status, client: ev.client, elapsedMs: ev.elapsedMs }),
            },
            failureClass: code, rootCauseKey: `${ev.action ?? "runtime"}:${code}`,
            title: `[${ev.client ?? "runtime"}] ${ev.action ?? "incident"}: ${code}`,
            description: `Production runtime fault (${code}) observed in quality-workflow evidence.`,
            impactScore: severity === "p0" ? 80 : 35,
            oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: [code], ...(ev.status ? { maxHttpStatus: 499 } : {}) },
            snapshot: {
              receiveId: row.receiveId,
              ...(typeof ev.elapsedMs === "number" && Number.isFinite(ev.elapsedMs)
                ? { elapsedMs: ev.elapsedMs, p95Ms: ev.elapsedMs }
                : {}),
              event: ev,
            },
          });
        } else if (ev.stage === "confirmed" || ev.stage === "ui_updated" || ev.stage === "state_updated") {
          const fp = stableFingerprint("qw-ok", [ev.action, ev.client]);
          const observedLatencyMs =
            typeof ev.elapsedMs === "number" && Number.isFinite(ev.elapsedMs) ? ev.elapsedMs : undefined;
          out.signals.push({
            id: `qw-ev:${row.receiveId}`, source: "quality-workflow:evidence", suite: "runtime-quality",
            fingerprint: fp, severity: "info", isHealthy: true, sourceRevision: ev.sourceRevision ?? null,
            occurredAt, payloadRef: `evidence.sqlite#events:${row.receiveId}`,
            metadata: redactObject({ action: ev.action, stage: ev.stage, elapsedMs: ev.elapsedMs, client: ev.client }),
          });
          stat.signalsIngested += 1;
          if (healthySamples < 4) {
            healthySamples += 1;
            out.candidates.push({
              caseId: makeLivingCaseId("runtime-quality", `${fp}:sample:${row.receiveId}`),
              suite: "runtime-quality", source: "quality-workflow:evidence", originKind: "prod_distribution_sample",
              oracleKind: "hard_runtime", fingerprint: fp,
              title: `Healthy ${ev.action ?? "op"} baseline (${ev.client ?? "desktop"})`,
              description: "Production healthy runtime distribution baseline sample.",
              group: `living-runtime-quality-dist-${fp.slice(-6)}`, occurredAt, expectedHealthy: true,
              oracle: {
                kind: "hard_runtime",
                expectedHealthy: true,
                ...(observedLatencyMs !== undefined
                  ? { maxLatencyMs: Math.max(1500, Math.round(observedLatencyMs * 3)) }
                  : {}),
              },
              snapshot: redactObject({
                receiveId: row.receiveId,
                ...(observedLatencyMs !== undefined ? { elapsedMs: observedLatencyMs, p95Ms: observedLatencyMs } : {}),
                event: ev,
              }),
            });
            stat.livingCasesCandidate += 1;
          }
        }
      }
    }

    if (hasTable(db, "operation_durations")) {
      const prevDur = Number(ledger.getWatermark("quality-workflow:durations")?.cursor ?? "0") || 0;
      const dRows = db.prepare("SELECT opKey, client, action, sourceRevision, elapsedMs, receiveId, at FROM operation_durations WHERE receiveId > ? ORDER BY receiveId ASC LIMIT ?")
        .all(prevDur, maxBatch) as Array<{ opKey: string; client: string; action: string; sourceRevision: string; elapsedMs: number; receiveId: number; at: string }>;
      let maxDurId = prevDur;
      for (const r of dRows) {
        if (r.receiveId > maxDurId) maxDurId = r.receiveId;
        const budgetMs = r.action === "connection_recover" ? 5000 : 2000;
        const slow = r.elapsedMs > budgetMs;
        const fp = stableFingerprint("qw-lat", [r.client, r.action]);
        const signal: EvolutionSignalRecord = {
          id: `qw-dur:${r.opKey}`, source: "quality-workflow:durations", suite: "runtime-quality",
          fingerprint: fp, severity: slow ? "p1" : "info", isHealthy: !slow,
          sourceRevision: r.sourceRevision ?? null, occurredAt: r.at ?? nowIso,
          payloadRef: `evidence.sqlite#operation_durations:${r.receiveId}`,
          metadata: { client: r.client, action: r.action, elapsedMs: r.elapsedMs, budgetMs },
        };
        if (slow) {
          pushFaultRecord(out, stat, {
            signal, failureClass: "latency_budget_exceeded", rootCauseKey: `latency:${r.client}:${r.action}`,
            title: `Slow ${r.action} on ${r.client} (${r.elapsedMs}ms > ${budgetMs}ms)`,
            description: `Observed ${r.elapsedMs}ms exceeding ${budgetMs}ms budget.`, impactScore: 40,
            oracle: { kind: "hard_runtime", expectedHealthy: true, maxLatencyMs: budgetMs },
            snapshot: { ...r, elapsedMs: r.elapsedMs, p95Ms: r.elapsedMs },
          });
        } else {
          out.signals.push(signal);
          stat.signalsIngested += 1;
        }
      }
      if (maxDurId > prevDur) out.watermarks.push({ source: "quality-workflow:durations", cursor: String(maxDurId) });
    }

    if (hasTable(db, "state")) {
      const stateRow = db.prepare("SELECT body FROM state WHERE id = 1").get() as { body: string } | undefined;
      const parsed = safeJsonParse<{ ledger?: { revision?: number; issues?: QualityLedgerIssue[] } }>(stateRow?.body);
      const rev = Number(parsed?.ledger?.revision ?? 0);
      const prevRev = Number(ledger.getWatermark("quality-workflow:ledger")?.cursor ?? "-1");
      if (parsed?.ledger && rev > prevRev) {
        for (const item of (parsed.ledger.issues ?? []).filter((i) => i.status !== "closed").slice(0, 30)) {
          const key = item.groupKey ?? item.issueId ?? "unknown";
          const fp = stableFingerprint("qw-ledger", [key]);
          const title = redactSensitiveText(item.summary || `Quality ledger issue ${key}`).slice(0, 140);
          pushFaultRecord(out, stat, {
            signal: {
              id: `qw-ledger:${item.issueId ?? fp}:r${rev}`, source: "quality-workflow:ledger", suite: "runtime-quality",
              fingerprint: fp, severity: "p1", isHealthy: false, sourceRevision: null,
              occurredAt: item.lastAt ?? item.firstAt ?? nowIso,
              payloadRef: `evidence.sqlite#state.ledger:${item.issueId ?? key}`,
              metadata: redactObject({ issueId: item.issueId, groupKey: key, status: item.status, evidenceCount: item.evidenceIds?.length ?? 0 }),
            },
            failureClass: "quality_ledger_open", rootCauseKey: key, title,
            description: redactSensitiveText(item.cause || title).slice(0, 300), impactScore: 45,
            oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: [key] },
            snapshot: { issueId: item.issueId, groupKey: key, summary: item.summary, cause: item.cause, impact: item.impact },
          });
        }
        out.watermarks.push({ source: "quality-workflow:ledger", cursor: String(rev) });
      }
    }

    stat.nextCursor = String(maxReceiveId);
    if (maxReceiveId > prevCursor) out.watermarks.push({ source: "quality-workflow:evidence", cursor: String(maxReceiveId) });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  } finally {
    db.close();
  }
}

function harvestPerfDb(
  ledger: EvolutionLedgerStore,
  dbPath: string | null,
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("quality-workflow:perf", dbPath);
  out.stats.push(stat);
  const db = openReadonlySqlite(dbPath);
  if (!db) return;
  try {
    const prevWm = ledger.getWatermark("quality-workflow:perf");
    const prevCursor = Number(prevWm?.cursor ?? "0") || 0;
    stat.previousCursor = prevWm?.cursor ?? null;
    if (!hasTable(db, "perf_records")) return;
    const rows = db.prepare("SELECT id, kind, client, sourceRevision, at, body FROM perf_records WHERE id > ? ORDER BY id ASC LIMIT ?")
      .all(prevCursor, maxBatch) as Array<{ id: number; kind: string; client: string; sourceRevision: string; at: string; body: string }>;
    let maxId = prevCursor;
    let healthyCount = 0;

    for (const row of rows) {
      if (row.id > maxId) maxId = row.id;
      const body = safeJsonParse<PerfBody>(row.body) ?? {};
      let regressed = false;
      let severity: SignalSeverity = "info";
      let metricMs = 0;
      let thresholdMs = 500;
      if (row.kind === "terminal_output_paint") {
        metricMs = Number(body.paintMs ?? 0);
        thresholdMs = 250;
        regressed = metricMs > thresholdMs;
        severity = metricMs >= 800 ? "p1" : regressed ? "p2" : "info";
      } else if (row.kind === "terminal_render_jank") {
        metricMs = Number(body.maxLongTaskMs ?? 0);
        thresholdMs = 300;
        regressed = metricMs >= thresholdMs;
        severity = metricMs >= 500 ? "p0" : regressed ? "p1" : "info";
      } else if (row.kind === "connection_recover_stages") {
        metricMs = Math.max(Number(body.recoveryMs ?? 0), Number(body.wsHandshakeMs ?? 0));
        thresholdMs = 3000;
        regressed = metricMs > thresholdMs;
        severity = regressed ? "p1" : "info";
      }
      const fp = stableFingerprint("qw-perf", [row.kind, row.client]);
      const signal: EvolutionSignalRecord = {
        id: `qw-perf:${row.id}`, source: "quality-workflow:perf", suite: "runtime-quality",
        fingerprint: fp, severity, isHealthy: !regressed, sourceRevision: row.sourceRevision ?? null,
        occurredAt: row.at ?? nowIso, payloadRef: `perf-telemetry.sqlite#perf_records:${row.id}`,
        metadata: {
          kind: row.kind, client: row.client, metricMs, thresholdMs,
          // The budget uses max(handshake, recovery). Replay needs the actual stage and its identity.
          ...(row.kind === "connection_recover_stages" && typeof body.recoveryMs === "number" && {
            recoveryMs: body.recoveryMs, launchId: body.launchId, operationId: body.operationId,
          }),
        },
      };
      if (regressed) {
        pushFaultRecord(out, stat, {
          signal, failureClass: `perf_${row.kind}`, rootCauseKey: `perf:${row.client}:${row.kind}`,
          title: `Perf regression ${row.kind} on ${row.client} (${metricMs}ms >= ${thresholdMs}ms)`,
          description: `Performance telemetry exceeded P95 budget (${metricMs}ms vs ${thresholdMs}ms).`,
          impactScore: severity === "p0" ? 70 : 35,
          oracle: { kind: "hard_runtime", expectedHealthy: true, maxLatencyMs: thresholdMs, metricKind: row.kind },
          snapshot: { id: row.id, kind: row.kind, client: row.client, elapsedMs: metricMs, p95Ms: metricMs, metricMs, body },
        });
      } else {
        out.signals.push(signal);
        stat.signalsIngested += 1;
        if (healthyCount < 3) {
          healthyCount += 1;
          out.candidates.push({
            caseId: makeLivingCaseId("runtime-quality", `${fp}:ok:${row.id}`), suite: "runtime-quality",
            source: "quality-workflow:perf", originKind: "prod_distribution_sample", oracleKind: "hard_runtime",
            fingerprint: fp, title: `Perf baseline ${row.kind} (${row.client}, ${metricMs}ms)`,
            description: "Healthy production performance distribution sample.",
            group: `living-runtime-quality-perf-${fp.slice(-6)}`, occurredAt: signal.occurredAt, expectedHealthy: true,
            oracle: { kind: "hard_runtime", expectedHealthy: true, maxLatencyMs: thresholdMs },
            snapshot: redactObject({ id: row.id, kind: row.kind, client: row.client, elapsedMs: metricMs, p95Ms: metricMs, metricMs, body }),
          });
          stat.livingCasesCandidate += 1;
        }
      }
    }
    stat.nextCursor = String(maxId);
    if (maxId > prevCursor) out.watermarks.push({ source: "quality-workflow:perf", cursor: String(maxId) });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  } finally {
    db.close();
  }
}

const MAX_TRACKED_BACKEND_LOG_FILES = 14;

function parseBackendLogCursor(raw: string | null | undefined): {
  isFirstScan: boolean;
  files: Record<string, number>;
} {
  if (!raw || !raw.trim()) return { isFirstScan: true, files: {} };
  const parsed = safeJsonParse<{ version?: number; files?: Record<string, unknown> }>(raw);
  if (parsed && parsed.files && typeof parsed.files === "object" && !Array.isArray(parsed.files)) {
    const files: Record<string, number> = {};
    for (const [name, offset] of Object.entries(parsed.files)) {
      if (typeof offset === "number" && Number.isFinite(offset) && offset >= 0) {
        files[name] = Math.floor(offset);
      }
    }
    return { isFirstScan: false, files };
  }
  const colonIdx = raw.lastIndexOf(":");
  if (colonIdx > 0) {
    const file = raw.slice(0, colonIdx);
    const offset = Number(raw.slice(colonIdx + 1));
    if (file && Number.isFinite(offset) && offset >= 0) {
      return { isFirstScan: false, files: { [file]: Math.floor(offset) } };
    }
  }
  return { isFirstScan: true, files: {} };
}

function harvestLogsAndIncidents(
  ledger: EvolutionLedgerStore,
  sources: DiscoveredProductionSources,
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const logStat = emptyStats("logs:backend", sources.backendLogsDir);
  out.stats.push(logStat);
  if (sources.backendLogsDir) {
    try {
      const logFiles = fs
        .readdirSync(sources.backendLogsDir)
        .filter((f) => f.endsWith(".jsonl") || f.endsWith(".log"))
        .sort((a, b) => a.localeCompare(b))
        .slice(-MAX_TRACKED_BACKEND_LOG_FILES);
      const prevWm = ledger.getWatermark("logs:backend");
      logStat.previousCursor = prevWm?.cursor ?? null;
      const parsedCursor = parseBackendLogCursor(prevWm?.cursor);
      const nextFiles: Record<string, number> = { ...parsedCursor.files };
      let remainingBytes = Math.max(524_288, maxBatch * 1024);
      let changed = false;

      for (const fileName of logFiles) {
        const filePath = path.join(sources.backendLogsDir, fileName);
        let st: fs.Stats;
        try {
          st = fs.statSync(filePath);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;

        const hasTrackedOffset = Object.prototype.hasOwnProperty.call(nextFiles, fileName);
        const prevOffset = hasTrackedOffset ? nextFiles[fileName]! : undefined;
        const startOffset =
          prevOffset !== undefined
            ? st.size < prevOffset
              ? 0
              : prevOffset
            : parsedCursor.isFirstScan
              ? Math.max(0, st.size - 262_144)
              : 0;

        if (st.size <= startOffset) {
          if (nextFiles[fileName] !== st.size) {
            nextFiles[fileName] = st.size;
            changed = true;
          }
          continue;
        }
        if (remainingBytes <= 0) break;

        const toRead = Math.min(remainingBytes, st.size - startOffset);
        const buf = Buffer.alloc(toRead);
        const fd = fs.openSync(filePath, "r");
        try { fs.readSync(fd, buf, 0, toRead, startOffset); } finally { fs.closeSync(fd); }

        let consumedBytes = toRead;
        if (startOffset + toRead < st.size) {
          const lastNl = buf.lastIndexOf(0x0a);
          if (lastNl >= 0) consumedBytes = lastNl + 1;
        }

        let chunkText = buf.subarray(0, consumedBytes).toString("utf8");
        if (startOffset > 0 && !hasTrackedOffset) {
          const firstNl = chunkText.indexOf("\n");
          chunkText = firstNl >= 0 ? chunkText.slice(firstNl + 1) : "";
        }

        let idx = 0;
        for (const line of chunkText.split(/\r?\n/)) {
          if (!line.trim()) continue;
          idx += 1;
          const entry = safeJsonParse<{ timestamp?: string; level?: string; event?: string; component?: string; message?: string }>(line);
          if (!entry) continue;
          if (!(entry.level === "error" || entry.level === "fatal" || /stalled|crash|unhandled|exception/i.test(entry.event ?? ""))) continue;
          const evName = entry.event ?? entry.component ?? "backend_error";
          const fp = stableFingerprint("be-log", [evName, entry.component]);
          const severity: SignalSeverity = entry.level === "fatal" || /stalled|crash/i.test(evName) ? "p0" : "p1";
          const title = redactSensitiveText(`Backend log ${entry.level ?? "error"}: ${evName}`).slice(0, 140);
          pushFaultRecord(out, logStat, {
            signal: {
              id: `be-log:${fileName}:${startOffset}:${idx}`, source: "logs:backend", suite: "runtime-quality",
              fingerprint: fp, severity, isHealthy: false, sourceRevision: null, occurredAt: entry.timestamp ?? nowIso,
              payloadRef: `${fileName}@${startOffset}`, metadata: redactObject({ level: entry.level, event: evName, component: entry.component }),
            },
            failureClass: evName, rootCauseKey: `backend-log:${evName}`, title,
            description: redactSensitiveText(entry.message ?? title).slice(0, 280),
            impactScore: severity === "p0" ? 75 : 30,
            oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: [evName] }, snapshot: entry,
          });
        }

        nextFiles[fileName] = startOffset + consumedBytes;
        remainingBytes -= consumedBytes;
        changed = true;
      }

      if (logFiles.length > 0 || Object.keys(nextFiles).length > 0) {
        const recentKeys = Object.keys(nextFiles)
          .sort((a, b) => a.localeCompare(b))
          .slice(-MAX_TRACKED_BACKEND_LOG_FILES);
        const prunedFiles: Record<string, number> = {};
        for (const k of recentKeys) prunedFiles[k] = nextFiles[k]!;
        const nextCursor = JSON.stringify({ version: 2, files: prunedFiles });
        logStat.nextCursor = nextCursor;
        if (changed || nextCursor !== (prevWm?.cursor ?? "")) {
          out.watermarks.push({ source: "logs:backend", cursor: nextCursor });
        }
      }
    } catch (err) {
      logStat.error = err instanceof Error ? err.message : String(err);
    }
  }

  const incStat = emptyStats("desktop-incidents", sources.desktopIncidentsDir);
  out.stats.push(incStat);
  if (sources.desktopIncidentsDir) {
    try {
      const prevWm = ledger.getWatermark("desktop-incidents");
      const prevFile = prevWm?.cursor ?? "";
      incStat.previousCursor = prevWm?.cursor ?? null;
      let lastFile = prevFile;
      for (const file of fs.readdirSync(sources.desktopIncidentsDir).filter((f) => f.endsWith(".json")).sort()) {
        if (file <= prevFile) continue;
        lastFile = file;
        const raw = safeJsonParse<Record<string, unknown>>(fs.readFileSync(path.join(sources.desktopIncidentsDir, file), "utf8"));
        if (!raw) continue;
        const kind = String(raw.kind ?? raw.code ?? "desktop_crash");
        const fp = stableFingerprint("desk-inc", [kind]);
        pushFaultRecord(out, incStat, {
          signal: {
            id: `desk-inc:${file}`, source: "desktop-incidents", suite: "runtime-quality", fingerprint: fp,
            severity: "p0", isHealthy: false, sourceRevision: typeof raw.sourceRevision === "string" ? raw.sourceRevision : null,
            occurredAt: typeof raw.occurredAt === "string" ? raw.occurredAt : nowIso, payloadRef: file, metadata: redactObject({ kind }),
          },
          failureClass: kind, rootCauseKey: `desktop:${kind}`, title: `Desktop incident: ${kind}`,
          description: "Captured desktop incident snapshot.", impactScore: 90, isCoreAnchor: true,
          oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: [kind] }, snapshot: raw,
        });
      }
      incStat.nextCursor = lastFile || null;
      if (lastFile && lastFile !== prevFile) out.watermarks.push({ source: "desktop-incidents", cursor: lastFile });
    } catch (err) {
      incStat.error = err instanceof Error ? err.message : String(err);
    }
  }
}

export function harvestQualityAndPerf(
  ledger: EvolutionLedgerStore,
  sources: DiscoveredProductionSources,
  options?: { maxBatchPerSource?: number; nowIso?: string },
): DomainHarvestOutput {
  const maxBatch = options?.maxBatchPerSource ?? 500;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const out: DomainHarvestOutput = { stats: [], signals: [], issues: [], candidates: [], watermarks: [] };
  harvestEvidenceDb(ledger, sources.qualityEvidenceDb, maxBatch, nowIso, out);
  harvestPerfDb(ledger, sources.qualityPerfDb, maxBatch, nowIso, out);
  harvestLogsAndIncidents(ledger, sources, maxBatch, nowIso, out);
  return out;
}
