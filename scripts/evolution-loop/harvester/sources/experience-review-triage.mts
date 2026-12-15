import fs from "node:fs";
import path from "node:path";
import type { EvolutionLedgerStore } from "../../ledger/store.mts";
import type { EvolutionSignalRecord, HarvestSourceStats, LivingCaseOracleKind, SignalSeverity } from "../../types.mts";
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

const emptyStats = (source: string, p: string | null): HarvestSourceStats => ({
  source, available: Boolean(p), path: p, previousCursor: null, nextCursor: null,
  signalsIngested: 0, issuesUpserted: 0, livingCasesCandidate: 0,
});

function emitFault(
  out: DomainHarvestOutput,
  stat: HarvestSourceStats,
  p: {
    signal: EvolutionSignalRecord;
    failureClass: string;
    rootCauseKey: string;
    title: string;
    description: string;
    oracleKind: LivingCaseOracleKind;
    impactScore: number;
    oracle: Record<string, unknown>;
    snapshot: Record<string, unknown>;
    isCoreAnchor?: boolean;
  },
): void {
  out.signals.push(p.signal);
  out.issues.push({ signal: p.signal, failureClass: p.failureClass, rootCauseKey: p.rootCauseKey, title: p.title, impactScore: p.impactScore });
  out.candidates.push({
    caseId: makeLivingCaseId(p.signal.suite, p.signal.fingerprint),
    suite: p.signal.suite, source: p.signal.source, originKind: "failure_harvest", oracleKind: p.oracleKind,
    isCoreAnchor: Boolean(p.isCoreAnchor || p.signal.severity === "p0"),
    fingerprint: p.signal.fingerprint, title: p.title, description: p.description,
    group: `living-${p.signal.suite}-${p.signal.fingerprint.slice(-8)}`, occurredAt: p.signal.occurredAt,
    expectedHealthy: false, oracle: p.oracle, snapshot: redactObject(p.snapshot),
  });
  stat.signalsIngested += 1;
  stat.issuesUpserted += 1;
  stat.livingCasesCandidate += 1;
}

function harvestExperienceStores(
  ledger: EvolutionLedgerStore,
  dbPaths: string[],
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("experience:production", dbPaths[0] ?? null);
  stat.available = dbPaths.length > 0;
  out.stats.push(stat);
  if (dbPaths.length === 0) return;

  const prevWm = ledger.getWatermark("experience:production");
  stat.previousCursor = prevWm?.cursor ?? null;
  const cursors = safeJsonParse<Record<string, number>>(prevWm?.cursor) ?? {};
  let changed = false;
  let healthySamples = 0;

  for (const dbPath of dbPaths.slice(0, 12)) {
    const projectKey = path.basename(path.dirname(dbPath));
    const prevRowId = Number(cursors[projectKey] ?? 0) || 0;
    const db = openReadonlySqlite(dbPath);
    if (!db) continue;
    try {
      if (!hasTable(db, "documents")) continue;
      const limit = Math.max(50, Math.floor(maxBatch / Math.min(dbPaths.length, 4)));
      const rows = db.prepare(
        "SELECT rowid AS rid, bucket, id, value FROM documents WHERE bucket IN ('candidates','revisions','jobs','injections','feedback','records') AND rowid > ? ORDER BY rowid ASC LIMIT ?",
      ).all(prevRowId, limit) as Array<{ rid: number; bucket: string; id: string; value: string }>;
      let maxRid = prevRowId;
      for (const row of rows) {
        if (row.rid > maxRid) maxRid = row.rid;
        const doc = safeJsonParse<Record<string, unknown>>(row.value);
        if (!doc) continue;
        const occurredAt = String(doc.updatedAt ?? doc.recordedAt ?? doc.createdAt ?? doc.at ?? nowIso);
        const status = String(doc.status ?? doc.state ?? "");
        const decision = String(doc.decision ?? "");
        const result = String(doc.result ?? doc.outcome ?? "");
        const isFault =
          (row.bucket === "jobs" && (status === "failed" || Boolean(doc.error))) ||
          (row.bucket === "injections" && (Boolean(doc.retriggered) || Boolean(doc.dismissed) || result === "failed")) ||
          (row.bucket === "feedback" && (decision === "dismissed" || result === "failed")) ||
          ((row.bucket === "candidates" || row.bucket === "revisions" || row.bucket === "records") &&
            (status === "needs_revalidation" || status === "rejected" || status === "failed"));

        if (isFault) {
          const reason = String(doc.dismissReason ?? doc.revalidationReason ?? doc.error ?? status ?? decision ?? "fault");
          const oracleKind: LivingCaseOracleKind = row.bucket === "feedback" || row.bucket === "injections" ? "implicit_user_feedback" : "hard_runtime";
          const severity: SignalSeverity = row.bucket === "jobs" || row.bucket === "injections" ? "p1" : "p2";
          const fp = stableFingerprint("exp", [row.bucket, reason.slice(0, 60), String(doc.id ?? row.id)]);
          const title = redactSensitiveText(`Experience ${row.bucket} issue (${reason.slice(0, 80)})`).slice(0, 140);
          emitFault(out, stat, {
            signal: {
              id: `exp:${projectKey}:${row.bucket}:${row.id}`, source: "experience:production", suite: "experience-memory",
              fingerprint: fp, severity, isHealthy: false, sourceRevision: null, occurredAt,
              payloadRef: `experience/${projectKey}#${row.bucket}:${row.id}`,
              metadata: redactObject({ bucket: row.bucket, status, decision, result, reason: reason.slice(0, 120) }),
            },
            failureClass: `experience_${row.bucket}_${status || decision || "fault"}`,
            rootCauseKey: `exp:${row.bucket}:${reason.slice(0, 48)}`, title,
            description: redactSensitiveText(String(doc.title ?? doc.reason ?? title)).slice(0, 280),
            oracleKind, impactScore: severity === "p1" ? 45 : 25,
            oracle: { kind: oracleKind, expectedHealthy: true, bucket: row.bucket, forbiddenErrorCodes: [reason.slice(0, 64)] },
            snapshot: { bucket: row.bucket, id: row.id, status, decision, result, title: doc.title, reason },
          });
        } else {
          const fp = stableFingerprint("exp-ok", [row.bucket, projectKey]);
          out.signals.push({
            id: `exp:${projectKey}:${row.bucket}:${row.id}`, source: "experience:production", suite: "experience-memory",
            fingerprint: fp, severity: "info", isHealthy: true, sourceRevision: null, occurredAt,
            payloadRef: `experience/${projectKey}#${row.bucket}:${row.id}`, metadata: { bucket: row.bucket, status },
          });
          stat.signalsIngested += 1;
          if (healthySamples < 3 && (row.bucket === "records" || row.bucket === "revisions" || status === "completed")) {
            healthySamples += 1;
            out.candidates.push({
              caseId: makeLivingCaseId("experience-memory", `${fp}:ok:${row.rid}`), suite: "experience-memory",
              source: "experience:production", originKind: "prod_distribution_sample", oracleKind: "hard_runtime",
              fingerprint: fp, title: redactSensitiveText(`Healthy experience ${row.bucket} entry`).slice(0, 120),
              description: "Healthy production experience memory sample.",
              group: `living-experience-memory-dist-${fp.slice(-6)}`, occurredAt, expectedHealthy: true,
              oracle: { kind: "hard_runtime", expectedHealthy: true, bucket: row.bucket },
              snapshot: redactObject({ bucket: row.bucket, id: row.id, title: doc.title, status }),
            });
            stat.livingCasesCandidate += 1;
          }
        }
      }
      if (maxRid > prevRowId) { cursors[projectKey] = maxRid; changed = true; }
    } catch (err) {
      stat.error = err instanceof Error ? err.message : String(err);
    } finally {
      db.close();
    }
  }
  const nextJson = JSON.stringify(cursors);
  stat.nextCursor = nextJson;
  if (changed) out.watermarks.push({ source: "experience:production", cursor: nextJson });
}

interface ReviewStateRun {
  reviewId?: string; kind?: string; phase?: string; blockKind?: string;
  delivery?: string; deliveryError?: { code?: string; message?: string } | string | null;
  error?: { code?: string; message?: string } | string | null;
  errorCode?: string; errorMessage?: string; findingCount?: number; reviewerProvider?: string;
  updatedAt?: string; completedAt?: string; createdAt?: string;
}

interface CodeReviewStateFile {
  records?: Array<{ startedAt?: number; run?: ReviewStateRun }>;
}

const NON_FAULT_REVIEW_CODES = new Set([
  "review_goal_failed",
  "review_incomplete",
  "no_changes",
  "no_reviewable_changes",
  "review_stale",
  "human_control",
  "restart_requires_human",
  "reviewer_interrupted",
]);

function classifyReview(run: ReviewStateRun) {
  const errorCode = (typeof run.error === "string" ? run.error : run.error?.code) ?? run.errorCode;
  const guardrail = run.blockKind === "quality_gate" || run.blockKind === "human_handoff" ||
    run.phase === "cancelled" || (run.blockKind !== "runtime_fault" && !!errorCode && NON_FAULT_REVIEW_CODES.has(errorCode));
  const faults = new Set<string>();
  if (!guardrail && (run.phase === "failed" || run.phase === "blocked" || run.blockKind === "runtime_fault" || errorCode)) {
    faults.add(errorCode || `review_${run.phase ?? "fault"}`);
  }
  if (run.delivery === "unknown") faults.add("delivery_unknown");
  return { errorCode, guardrail, faults };
}

// The old collector grouped unrelated blocked reviews by provider. Only replace a
// group if every original signal can be accounted for, including behind the cursor.
function planReviewReclassification(ledger: EvolutionLedgerStore, records: NonNullable<CodeReviewStateFile["records"]>) {
  const runs = new Map(records.map(({ run }) => [run?.reviewId, run]));
  const replayIds = new Set<string>();
  const fingerprints: string[] = [];
  for (const issue of ledger.listIssues({ suite: "code-review-loop", status: ["detected", "case_ready", "verified"] })) {
    if (issue.status === "verified" && issue.blockReason !== "reconciled_non_fault_guardrail") continue;
    if (!NON_FAULT_REVIEW_CODES.has(issue.failureClass) &&
        !["review_blocked", "delivery_unavailable", "delivery_target_changed"].includes(issue.failureClass)) continue;
    const signals = ledger.listSignalsForFingerprint(issue.fingerprint, undefined, issue.occurrences);
    if (!signals.length || signals.length !== issue.occurrences) continue;
    const ids: string[] = [];
    for (const signal of signals) {
      const id = signal.metadata.reviewId;
      const run = typeof id === "string" ? runs.get(id) : undefined;
      if (!run?.reviewId || signal.source !== "code-review:state") break;
      const { faults, guardrail } = classifyReview(run);
      if (faults.has(issue.failureClass) || (!faults.size && !guardrail && run.phase !== "completed")) break;
      ids.push(run.reviewId);
    }
    if (ids.length !== signals.length) continue;
    fingerprints.push(issue.fingerprint);
    for (const id of ids) replayIds.add(id);
  }
  return { replayIds, fingerprints };
}

function harvestCodeReviewState(ledger: EvolutionLedgerStore, statePath: string | null, nowIso: string, out: DomainHarvestOutput): void {
  const stat = emptyStats("code-review:state", statePath);
  out.stats.push(stat);
  if (!statePath) return;
  try {
    const data = safeJsonParse<CodeReviewStateFile>(fs.readFileSync(statePath, "utf8"));
    const prevWm = ledger.getWatermark("code-review:state");
    const prevCursorMs = Number(prevWm?.cursor ?? "0") || 0;
    stat.previousCursor = prevWm?.cursor ?? null;
    let maxTsMs = prevCursorMs;
    let healthySamples = 0;

    const records = data?.records ?? [];
    const migration = planReviewReclassification(ledger, records);
    for (const rec of records) {
      const run = rec.run;
      if (!run?.reviewId) continue;
      const tsStr = run.completedAt ?? run.updatedAt ?? run.createdAt;
      const tsMs = tsStr ? Date.parse(tsStr) : Number(rec.startedAt ?? 0);
      const effectiveMs = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : Date.parse(nowIso);
      if (effectiveMs <= prevCursorMs && !migration.replayIds.has(run.reviewId)) continue;
      if (effectiveMs > maxTsMs) maxTsMs = effectiveMs;
      const occurredAt = new Date(effectiveMs).toISOString();

      const { errorCode, guardrail, faults } = classifyReview(run);
      const errMsg = (typeof run.error === "string" ? run.error : run.error?.message) ?? run.errorMessage;
      const deliveryMsg = typeof run.deliveryError === "string" ? run.deliveryError : run.deliveryError?.message;
      for (const code of faults) {
        const message = code === "delivery_unknown" ? deliveryMsg : errMsg;
        const fp = stableFingerprint("cr", [run.kind ?? "code", code, run.reviewerProvider]);
        const severity: SignalSeverity = code.includes("timeout") || run.phase === "failed" ? "p1" : "p2";
        const title = redactSensitiveText(`Code review ${code} (${run.reviewerProvider ?? "codex"})`).slice(0, 140);
        emitFault(out, stat, {
          signal: {
            id: `cr:${run.reviewId}:${run.phase ?? "x"}:${code}`, source: "code-review:state", suite: "code-review-loop",
            fingerprint: fp, severity, isHealthy: false, sourceRevision: null, occurredAt,
            payloadRef: `code-reviews#state.json:${run.reviewId}`,
            metadata: redactObject({ reviewId: run.reviewId, phase: run.phase, blockKind: run.blockKind, delivery: run.delivery, errorCode: code, provider: run.reviewerProvider }),
          },
          failureClass: code, rootCauseKey: `code-review:${code}`, title,
          description: redactSensitiveText(message ?? title).slice(0, 280),
          oracleKind: "hard_runtime", impactScore: severity === "p1" ? 45 : 25,
          oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: [code] },
          snapshot: { reviewId: run.reviewId, kind: run.kind, phase: run.phase, blockKind: run.blockKind, delivery: run.delivery, errorCode: code, errorMessage: message },
        });
      }
      if (!faults.size && (run.phase === "completed" || guardrail)) {
        const fp = stableFingerprint("cr-ok", [run.kind ?? "code", run.reviewerProvider]);
        out.signals.push({
          id: `cr:${run.reviewId}:${run.phase ?? "ok"}`, source: "code-review:state", suite: "code-review-loop",
          fingerprint: fp, severity: "info", isHealthy: true, sourceRevision: null, occurredAt,
          payloadRef: `code-reviews#state.json:${run.reviewId}`,
          metadata: { reviewId: run.reviewId, phase: run.phase, blockKind: run.blockKind, errorCode, findingCount: run.findingCount ?? 0, provider: run.reviewerProvider },
        });
        stat.signalsIngested += 1;
        if (run.phase === "completed" && healthySamples < 3) {
          healthySamples += 1;
          out.candidates.push({
            caseId: makeLivingCaseId("code-review-loop", `${fp}:ok:${run.reviewId.slice(0, 8)}`),
            suite: "code-review-loop", source: "code-review:state", originKind: "prod_distribution_sample",
            oracleKind: "hard_runtime", fingerprint: fp, title: `Healthy code review (${run.reviewerProvider ?? "codex"})`,
            description: "Completed production code review distribution sample.",
            group: `living-code-review-loop-dist-${fp.slice(-6)}`, occurredAt, expectedHealthy: true,
            oracle: { kind: "hard_runtime", expectedHealthy: true },
            snapshot: redactObject({ reviewId: run.reviewId, kind: run.kind, findingCount: run.findingCount, provider: run.reviewerProvider }),
          });
          stat.livingCasesCandidate += 1;
        }
      }
    }
    out.reclassifiedReviewIssues = migration.fingerprints;
    stat.nextCursor = String(maxTsMs);
    if (maxTsMs > prevCursorMs) out.watermarks.push({ source: "code-review:state", cursor: String(maxTsMs) });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  }
}

function harvestRuntimeStatus(
  ledger: EvolutionLedgerStore,
  electronJsonPath: string | null,
  triageJsonPath: string | null,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("runtime-status:triage", electronJsonPath ?? triageJsonPath);
  stat.available = Boolean(electronJsonPath || triageJsonPath);
  out.stats.push(stat);
  if (!electronJsonPath && !triageJsonPath) return;
  try {
    const prevWm = ledger.getWatermark("runtime-status:triage");
    stat.previousCursor = prevWm?.cursor ?? null;
    const [prevObservedRaw, prevRevRaw] = (prevWm?.cursor ?? "0:0").split(":");
    let nextObserved = Number(prevObservedRaw) || 0;
    let nextRev = Number(prevRevRaw) || 0;

    if (electronJsonPath) {
      const electron = safeJsonParse<{
        report?: { observedAt?: number; items?: Array<{ id?: string; capabilityId?: string; state?: string; summary?: string; attention?: string }> };
      }>(fs.readFileSync(electronJsonPath, "utf8"));
      const observedAt = Number(electron?.report?.observedAt ?? 0);
      if (observedAt > nextObserved) {
        nextObserved = observedAt;
        const occurredAt = new Date(observedAt).toISOString();
        let healthySamples = 0;
        for (const item of electron?.report?.items ?? []) {
          if (!item.id) continue;
          const unhealthy =
            (item.state !== "healthy" && item.state !== "disabled") ||
            (Boolean(item.attention) && item.attention !== "none");
          const fp = stableFingerprint("rt-status", [item.id, item.capabilityId, unhealthy ? item.state : "healthy"]);
          const severity: SignalSeverity = unhealthy ? (item.state === "error" || item.state === "unhealthy" ? "p0" : "p1") : "info";
          const signal: EvolutionSignalRecord = {
            id: `rt-electron:${item.id}:${observedAt}`, source: "runtime-status:triage", suite: "runtime-status-triage",
            fingerprint: fp, severity, isHealthy: !unhealthy, sourceRevision: null, occurredAt,
            payloadRef: `runtime-status/electron.json#${item.id}`,
            metadata: redactObject({ itemId: item.id, capabilityId: item.capabilityId, state: item.state, summary: item.summary }),
          };
          if (unhealthy) {
            const title = redactSensitiveText(`Runtime status ${item.state ?? "degraded"}: ${item.id}`).slice(0, 140);
            emitFault(out, stat, {
              signal, failureClass: `runtime_${item.state ?? "unhealthy"}`, rootCauseKey: `runtime-status:${item.id}`,
              title, description: redactSensitiveText(item.summary ?? title).slice(0, 260),
              oracleKind: "hard_runtime", impactScore: severity === "p0" ? 75 : 40,
              oracle: { kind: "hard_runtime", expectedHealthy: true, itemId: item.id, forbiddenErrorCodes: [String(item.state)] },
              snapshot: item as Record<string, unknown>,
            });
          } else {
            out.signals.push(signal);
            stat.signalsIngested += 1;
            if (item.state === "healthy" && healthySamples < 2) {
              healthySamples += 1;
              out.candidates.push({
                caseId: makeLivingCaseId("runtime-status-triage", `${fp}:ok:${observedAt}`), suite: "runtime-status-triage",
                source: "runtime-status:triage", originKind: "prod_distribution_sample", oracleKind: "hard_runtime",
                fingerprint: fp, title: `Healthy runtime-status snapshot: ${item.id}`,
                description: "Healthy runtime status baseline snapshot.",
                group: `living-runtime-status-triage-dist-${fp.slice(-6)}`, occurredAt, expectedHealthy: true,
                oracle: { kind: "hard_runtime", expectedHealthy: true, itemId: item.id },
                snapshot: redactObject(item as Record<string, unknown>),
              });
              stat.livingCasesCandidate += 1;
            }
          }
        }
      }
    }

    if (triageJsonPath) {
      const triage = safeJsonParse<{ revision?: number; incidents?: Record<string, { id?: string; itemId?: string; state?: string; summary?: string; updatedAt?: number }> }>(
        fs.readFileSync(triageJsonPath, "utf8"),
      );
      const rev = Number(triage?.revision ?? 0);
      if (rev > nextRev) {
        nextRev = rev;
        for (const inc of Object.values(triage?.incidents ?? {})) {
          if (!inc?.id) continue;
          const nonFault =
            inc.state === "resolved" ||
            inc.state === "awaiting_confirmation" ||
            inc.state === "dismissed" ||
            inc.state === "ignored";
          const occurredAt = inc.updatedAt ? new Date(inc.updatedAt).toISOString() : nowIso;
          const fp = stableFingerprint("rt-triage", [inc.itemId ?? inc.id, inc.state ?? "open"]);
          const signal: EvolutionSignalRecord = {
            id: `rt-triage:${inc.id}:r${rev}`, source: "runtime-status:triage", suite: "runtime-status-triage",
            fingerprint: fp, severity: nonFault ? "info" : "p1", isHealthy: nonFault, sourceRevision: null,
            occurredAt, payloadRef: `runtime-status-triage/state.json#${inc.id}`,
            metadata: redactObject({ incidentId: inc.id, itemId: inc.itemId, state: inc.state }),
          };
          if (!nonFault) {
            const title = redactSensitiveText(`Runtime triage incident (${inc.state ?? "open"}): ${inc.itemId ?? inc.id}`).slice(0, 140);
            emitFault(out, stat, {
              signal, failureClass: `triage_${inc.state ?? "open"}`, rootCauseKey: `triage:${inc.itemId ?? inc.id}`,
              title, description: redactSensitiveText(inc.summary ?? title).slice(0, 260),
              oracleKind: "hard_runtime", impactScore: 45,
              oracle: { kind: "hard_runtime", expectedHealthy: true, itemId: inc.itemId ?? inc.id },
              snapshot: inc as Record<string, unknown>,
            });
          } else {
            out.signals.push(signal);
            stat.signalsIngested += 1;
          }
        }
      }
    }

    const nextCursor = `${nextObserved}:${nextRev}`;
    stat.nextCursor = nextCursor;
    if (nextCursor !== (prevWm?.cursor ?? "0:0")) out.watermarks.push({ source: "runtime-status:triage", cursor: nextCursor });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  }
}

export function harvestExperienceReviewAndTriage(
  ledger: EvolutionLedgerStore,
  sources: DiscoveredProductionSources,
  options?: { maxBatchPerSource?: number; nowIso?: string },
): DomainHarvestOutput {
  const maxBatch = options?.maxBatchPerSource ?? 500;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const out: DomainHarvestOutput = { stats: [], signals: [], issues: [], candidates: [], watermarks: [] };
  harvestExperienceStores(ledger, sources.experienceDbs, maxBatch, nowIso, out);
  harvestCodeReviewState(ledger, sources.codeReviewStateJson, nowIso, out);
  harvestRuntimeStatus(ledger, sources.runtimeStatusElectronJson, sources.runtimeStatusTriageJson, nowIso, out);
  return out;
}
