import type { EvolutionLedgerStore } from "../../ledger/store.mts";
import type { EvolutionSignalRecord, EvolutionSuiteName, HarvestSourceStats } from "../../types.mts";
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

const USER_CORRECTION_RE = /没修好|漏了|错了|重做|还是不行|不对|re-?run|broken|wrong/i;
const FIVE_MIN_MS = 5 * 60 * 1000;
const TEN_MIN_MS = 10 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

interface ActivityFactRow {
  activity_offset: number;
  event_id: string;
  event_name: string;
  occurred_at_ms: number;
  actor_type: string;
  actor_agent: string | null;
  source_revision: string | null;
  terminal_session_id: string | null;
  thread_id: string | null;
  run_id: string | null;
  result_status: string | null;
  result_code: string | null;
  payload_json: string;
}

function emptyStats(source: string, p: string | null): HarvestSourceStats {
  return {
    source, available: Boolean(p), path: p, previousCursor: null, nextCursor: null,
    signalsIngested: 0, issuesUpserted: 0, livingCasesCandidate: 0,
  };
}

function extractTextFromPayload(payload: Record<string, unknown> | null): string {
  if (!payload) return "";
  for (const key of ["text", "prompt", "message", "query", "summary", "reason", "error"]) {
    const val = payload[key];
    if (typeof val === "string" && val.trim()) return val;
  }
  return JSON.stringify(payload).slice(0, 600);
}

function resolveDistributionSuite(row: ActivityFactRow, text: string): EvolutionSuiteName | null {
  const name = row.event_name.toLowerCase();
  if (name.startsWith("agent.tool.") || name.includes("lifecycle") || name.includes("trace")) return "trajectory-tracing";
  if (name.includes("handoff") || /handoff|交接|继续上次|resume/i.test(text)) return "handoff-continuity";
  if (name.includes("skill") || /(?:^|\s)[$/][a-z][a-z0-9-]*/i.test(text) || /\bskill\b/i.test(text)) return "skill-routing";
  if (name.includes("response") || name.includes("thread.started") || row.actor_agent) return "agent-role-prompts";
  return null;
}

function harvestActivityDb(
  ledger: EvolutionLedgerStore,
  dbPath: string | null,
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("activity:behavior_facts", dbPath);
  out.stats.push(stat);
  const db = openReadonlySqlite(dbPath);
  if (!db) return;
  try {
    if (!hasTable(db, "behavior_facts")) return;
    const prevWm = ledger.getWatermark("activity:behavior_facts");
    const prevCursor = Number(prevWm?.cursor ?? "0") || 0;
    stat.previousCursor = prevWm?.cursor ?? null;

    // Fast primary-key tail seek on first scan so 928MB production DB finishes in milliseconds.
    let startAfter = prevCursor;
    if (prevCursor === 0) {
      const maxRow = db.prepare("SELECT COALESCE(MAX(activity_offset), 0) AS m FROM behavior_facts").get() as { m: number };
      if (maxRow.m > maxBatch) startAfter = maxRow.m - maxBatch;
    }

    const rows = db.prepare(
      `SELECT activity_offset, event_id, event_name, occurred_at_ms, actor_type, actor_agent, source_revision,
              terminal_session_id, thread_id, run_id, result_status, result_code, payload_json
       FROM behavior_facts
       WHERE activity_offset > ?
       ORDER BY activity_offset ASC
       LIMIT ?`,
    ).all(startAfter, maxBatch) as ActivityFactRow[];

    const nowMs = Date.parse(nowIso);
    const cutoff30dMs = nowMs - THIRTY_DAYS_MS;
    const lastSupervisionComplete = new Map<string, { atMs: number; eventId: string; summary: string }>();
    const lastExpInject = new Map<string, { atMs: number; eventId: string; expKey: string }>();
    const lastScheduledOk = new Map<string, { atMs: number; eventId: string; taskKey: string }>();
    const distCounts: Record<string, number> = {};
    let maxOffset = prevCursor;

    for (const row of rows) {
      if (row.activity_offset > maxOffset) maxOffset = row.activity_offset;
      const payload = safeJsonParse<Record<string, unknown>>(row.payload_json);
      const text = extractTextFromPayload(payload);
      const occurredAt = new Date(row.occurred_at_ms || nowMs).toISOString();
      const sessionKey = row.terminal_session_id ?? row.thread_id ?? "";
      const evName = row.event_name.toLowerCase();

      // Track anchor events for L2 implicit user feedback detection.
      if (sessionKey && (evName.includes("supervision") || evName === "agent.response.observed" || evName.includes("completion"))) {
        if (row.result_status !== "failed" && String(payload?.outcome ?? "completed") === "completed") {
          lastSupervisionComplete.set(sessionKey, { atMs: row.occurred_at_ms, eventId: row.event_id, summary: text.slice(0, 200) });
        }
      }
      if (sessionKey && (evName.includes("experience") || Array.isArray(payload?.injectedExperienceIds))) {
        const expIds = Array.isArray(payload?.injectedExperienceIds) ? (payload?.injectedExperienceIds as string[]) : [];
        const expKey = expIds[0] ?? String(payload?.experienceId ?? payload?.errorCode ?? row.result_code ?? "exp");
        lastExpInject.set(sessionKey, { atMs: row.occurred_at_ms, eventId: row.event_id, expKey });
      }
      if (evName.includes("scheduled") && (row.result_status === "succeeded" || row.result_status === "completed" || evName.includes("completed"))) {
        const taskKey = String(payload?.taskId ?? row.run_id ?? "scheduled");
        lastScheduledOk.set(taskKey, { atMs: row.occurred_at_ms, eventId: row.event_id, taskKey });
      }

      // L2 Pattern 1: supervision completed -> user correction prompt within 5 minutes on same terminal session.
      const isUserPrompt = row.actor_type === "user" || evName.includes("user.query") || evName.includes("user.prompt");
      if (sessionKey && isUserPrompt && USER_CORRECTION_RE.test(text)) {
        const prevSup = lastSupervisionComplete.get(sessionKey);
        if (prevSup && row.occurred_at_ms >= prevSup.atMs && row.occurred_at_ms - prevSup.atMs <= FIVE_MIN_MS) {
          const fp = stableFingerprint("l2-sup-neg", [row.actor_agent ?? "agent", prevSup.summary.slice(0, 60)]);
          const signal: EvolutionSignalRecord = {
            id: `act-l2-sup:${row.activity_offset}`, source: "activity:behavior_facts", suite: "task-supervision",
            fingerprint: fp, severity: "p1", isHealthy: false, sourceRevision: row.source_revision,
            occurredAt, payloadRef: `activity.sqlite#offset:${row.activity_offset}`,
            metadata: redactObject({ oracleKind: "implicit_user_feedback", pattern: "post_completion_user_correction", deltaMs: row.occurred_at_ms - prevSup.atMs }),
          };
          const title = "L2 implicit feedback: user corrected agent within 5m of completion";
          out.signals.push(signal);
          out.issues.push({ signal, failureClass: "implicit_user_correction", rootCauseKey: `l2-supervision:${fp}`, title, impactScore: 60 });
          out.candidates.push({
            caseId: makeLivingCaseId("task-supervision", fp), suite: "task-supervision", source: "activity:behavior_facts",
            originKind: "failure_harvest", oracleKind: "implicit_user_feedback", fingerprint: fp, title,
            description: "User sent a negation/correction prompt within 5 minutes after completion.",
            group: `living-task-supervision-l2-${fp.slice(-8)}`, occurredAt, expectedHealthy: false,
            oracle: { kind: "implicit_user_feedback", expectedHealthy: true, pattern: "post_completion_user_correction", deltaMs: row.occurred_at_ms - prevSup.atMs },
            snapshot: redactObject({ completedEventId: prevSup.eventId, correctionEventId: row.event_id, userCorrectionExcerpt: text.slice(0, 400) }),
          });
          stat.signalsIngested += 1;
          stat.issuesUpserted += 1;
          stat.livingCasesCandidate += 1;
          lastSupervisionComplete.delete(sessionKey);
          continue;
        }
      }

      // L2 Pattern 2: experience injected -> same/subsequent error recurs in same session.
      if (sessionKey && (row.result_status === "failed" || evName.includes("error") || evName.includes("failed"))) {
        const prevExp = lastExpInject.get(sessionKey);
        if (prevExp && row.occurred_at_ms >= prevExp.atMs && row.occurred_at_ms - prevExp.atMs <= TEN_MIN_MS) {
          const errCode = row.result_code ?? String(payload?.errorCode ?? "recurring_error");
          const fp = stableFingerprint("l2-exp-recur", [prevExp.expKey, errCode]);
          const signal: EvolutionSignalRecord = {
            id: `act-l2-exp:${row.activity_offset}`, source: "activity:behavior_facts", suite: "experience-memory",
            fingerprint: fp, severity: "p1", isHealthy: false, sourceRevision: row.source_revision,
            occurredAt, payloadRef: `activity.sqlite#offset:${row.activity_offset}`,
            metadata: redactObject({ oracleKind: "implicit_user_feedback", pattern: "post_injection_error_recurrence", expKey: prevExp.expKey, errCode }),
          };
          const title = `L2 experience recurrence after injection (${prevExp.expKey} -> ${errCode})`;
          out.signals.push(signal);
          out.issues.push({ signal, failureClass: "experience_recurrence", rootCauseKey: `l2-exp:${prevExp.expKey}`, title, impactScore: 55 });
          out.candidates.push({
            caseId: makeLivingCaseId("experience-memory", fp), suite: "experience-memory", source: "activity:behavior_facts",
            originKind: "failure_harvest", oracleKind: "implicit_user_feedback", fingerprint: fp, title,
            description: "Error recurred in the same session after experience injection.",
            group: `living-experience-memory-l2-${fp.slice(-8)}`, occurredAt, expectedHealthy: false,
            oracle: { kind: "implicit_user_feedback", expectedHealthy: true, pattern: "post_injection_error_recurrence", forbiddenErrorCodes: [errCode] },
            snapshot: redactObject({ injectionEventId: prevExp.eventId, errorEventId: row.event_id, expKey: prevExp.expKey, errCode, excerpt: text.slice(0, 400) }),
          });
          stat.signalsIngested += 1;
          stat.issuesUpserted += 1;
          stat.livingCasesCandidate += 1;
          lastExpInject.delete(sessionKey);
          continue;
        }
      }

      // L2 Pattern 3: scheduled task succeeded -> manual cancel or rerun shortly after.
      if (evName.includes("cancel") || evName.includes("rerun") || evName.includes("retry")) {
        const taskKey = String(payload?.taskId ?? row.run_id ?? "scheduled");
        const prevSched = lastScheduledOk.get(taskKey);
        if (prevSched && row.occurred_at_ms >= prevSched.atMs && row.occurred_at_ms - prevSched.atMs <= TEN_MIN_MS) {
          const fp = stableFingerprint("l2-sched-rerun", [taskKey, evName]);
          const signal: EvolutionSignalRecord = {
            id: `act-l2-sched:${row.activity_offset}`, source: "activity:behavior_facts", suite: "subtask-orchestration",
            fingerprint: fp, severity: "p1", isHealthy: false, sourceRevision: row.source_revision,
            occurredAt, payloadRef: `activity.sqlite#offset:${row.activity_offset}`,
            metadata: redactObject({ oracleKind: "implicit_user_feedback", pattern: "post_success_manual_rerun", taskKey }),
          };
          const title = `L2 scheduled task manual cancel/rerun after success (${taskKey})`;
          out.signals.push(signal);
          out.issues.push({ signal, failureClass: "scheduled_manual_rerun", rootCauseKey: `l2-sched:${taskKey}`, title, impactScore: 50 });
          out.candidates.push({
            caseId: makeLivingCaseId("subtask-orchestration", fp), suite: "subtask-orchestration", source: "activity:behavior_facts",
            originKind: "failure_harvest", oracleKind: "implicit_user_feedback", fingerprint: fp, title,
            description: "User manually cancelled or re-ran a scheduled task immediately after reported success.",
            group: `living-subtask-orchestration-l2-${fp.slice(-8)}`, occurredAt, expectedHealthy: false,
            oracle: { kind: "implicit_user_feedback", expectedHealthy: true, pattern: "post_success_manual_rerun" },
            snapshot: redactObject({ successEventId: prevSched.eventId, overrideEventId: row.event_id, taskKey, eventName: row.event_name }),
          });
          stat.signalsIngested += 1;
          stat.issuesUpserted += 1;
          stat.livingCasesCandidate += 1;
          lastScheduledOk.delete(taskKey);
          continue;
        }
      }

      // Recent 30-day distribution sampling across trajectory-tracing, handoff-continuity, skill-routing, agent-role-prompts.
      const distSuite = resolveDistributionSuite(row, text);
      if (distSuite && row.occurred_at_ms >= cutoff30dMs) {
        // Routine non-zero exit codes on interactive shell tool calls (e.g. `rg` no-match exit_code:1)
        // are normal user/agent activity, not trajectory-tracing harness failures.
        const isRoutineToolExit =
          evName === "agent.tool.completed" &&
          (!row.result_code || /^exit_code:\d+$/i.test(row.result_code));
        if (row.result_status === "failed" && isRoutineToolExit) continue;
        const failed = row.result_status === "failed";
        const fp = stableFingerprint(`act-${distSuite}`, [row.event_name, row.actor_agent, row.result_code ?? "ok"]);
        if (failed) {
          const signal: EvolutionSignalRecord = {
            id: `act-fail:${row.activity_offset}`, source: "activity:behavior_facts", suite: distSuite,
            fingerprint: fp, severity: "p2", isHealthy: false, sourceRevision: row.source_revision,
            occurredAt, payloadRef: `activity.sqlite#offset:${row.activity_offset}`,
            metadata: redactObject({ eventName: row.event_name, actorAgent: row.actor_agent, resultCode: row.result_code }),
          };
          out.signals.push(signal);
          out.issues.push({ signal, failureClass: row.result_code ?? row.event_name, rootCauseKey: `${distSuite}:${row.event_name}`, title: `${distSuite} failure: ${row.event_name}`, impactScore: 25 });
          out.candidates.push({
            caseId: makeLivingCaseId(distSuite, fp), suite: distSuite, source: "activity:behavior_facts",
            originKind: "failure_harvest", oracleKind: "hard_runtime", fingerprint: fp,
            title: `${distSuite} fault: ${row.event_name}`, description: redactSensitiveText(text || row.event_name).slice(0, 240),
            group: `living-${distSuite}-${fp.slice(-8)}`, occurredAt, expectedHealthy: false,
            oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: [row.result_code ?? row.event_name] },
            snapshot: redactObject({ eventId: row.event_id, eventName: row.event_name, actorAgent: row.actor_agent, excerpt: text.slice(0, 400) }),
          });
          stat.signalsIngested += 1;
          stat.issuesUpserted += 1;
          stat.livingCasesCandidate += 1;
        } else if ((distCounts[distSuite] ?? 0) < 4) {
          distCounts[distSuite] = (distCounts[distSuite] ?? 0) + 1;
          out.signals.push({
            id: `act-dist:${row.activity_offset}`, source: "activity:behavior_facts", suite: distSuite,
            fingerprint: fp, severity: "info", isHealthy: true, sourceRevision: row.source_revision,
            occurredAt, payloadRef: `activity.sqlite#offset:${row.activity_offset}`,
            metadata: redactObject({ eventName: row.event_name, actorAgent: row.actor_agent }),
          });
          out.candidates.push({
            caseId: makeLivingCaseId(distSuite, `${fp}:d:${row.activity_offset}`), suite: distSuite,
            source: "activity:behavior_facts", originKind: "prod_distribution_sample", oracleKind: "hard_runtime",
            fingerprint: fp, title: `${distSuite} prod slice: ${row.event_name}`,
            description: "Recent 30-day production traffic distribution sample.",
            group: `living-${distSuite}-dist-${fp.slice(-6)}`, occurredAt, expectedHealthy: true,
            oracle: { kind: "hard_runtime", expectedHealthy: true },
            snapshot: redactObject({ eventId: row.event_id, eventName: row.event_name, actorAgent: row.actor_agent, excerpt: text.slice(0, 320) }),
          });
          stat.signalsIngested += 1;
          stat.livingCasesCandidate += 1;
        }
      }
    }

    stat.nextCursor = String(maxOffset);
    if (maxOffset > prevCursor) out.watermarks.push({ source: "activity:behavior_facts", cursor: String(maxOffset) });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  } finally {
    db.close();
  }
}

function harvestSessionSearchDb(
  ledger: EvolutionLedgerStore,
  dbPath: string | null,
  maxBatch: number,
  nowIso: string,
  out: DomainHarvestOutput,
): void {
  const stat = emptyStats("session-search:records", dbPath);
  out.stats.push(stat);
  const db = openReadonlySqlite(dbPath);
  if (!db) return;
  try {
    if (!hasTable(db, "records") || !hasTable(db, "chunks")) return;
    const prevWm = ledger.getWatermark("session-search:records");
    const prevCursor = Number(prevWm?.cursor ?? "0") || 0;
    stat.previousCursor = prevWm?.cursor ?? null;

    let startAfter = prevCursor;
    if (prevCursor === 0) {
      const maxRow = db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM records").get() as { m: number };
      if (maxRow.m > maxBatch) startAfter = maxRow.m - maxBatch;
    }

    const rows = db.prepare(
      `SELECT sub.rid, sub.id, sub.source, sub.kind, sub.occurredAt, sub.toolName,
              COALESCE((SELECT substr(c.chat || c.act || c.output, 1, 800) FROM chunks c WHERE c.recordId = sub.id LIMIT 1), '') AS snippet
       FROM (
         SELECT rowid AS rid, id, source, kind, occurredAt, toolName
         FROM records
         WHERE rowid > ?
         ORDER BY rowid ASC
         LIMIT ?
       ) AS sub`,
    ).all(startAfter, maxBatch) as Array<{
      rid: number; id: string; source: string; kind: string; occurredAt: string | null; toolName: string | null; snippet: string;
    }>;

    const lastAssistantBySource = new Map<string, { atMs: number; id: string; snippet: string }>();
    let maxRid = prevCursor;
    let healthySamples = 0;

    for (const row of rows) {
      if (row.rid > maxRid) maxRid = row.rid;
      const occurredAt = row.occurredAt ?? nowIso;
      const atMs = Date.parse(occurredAt) || Date.parse(nowIso);
      if (row.kind === "assistant") {
        lastAssistantBySource.set(row.source, { atMs, id: row.id, snippet: row.snippet });
        if (healthySamples < 3 && row.snippet.trim().length > 20) {
          healthySamples += 1;
          const suite: EvolutionSuiteName = /handoff|交接/i.test(row.snippet)
            ? "handoff-continuity"
            : /\$[a-z0-9-]+|skill/i.test(row.snippet)
              ? "skill-routing"
              : "agent-role-prompts";
          const fp = stableFingerprint("ss-dist", [suite, row.source]);
          out.signals.push({
            id: `ss-rec:${row.id}`, source: "session-search:records", suite, fingerprint: fp,
            severity: "info", isHealthy: true, sourceRevision: null, occurredAt,
            payloadRef: `session-search#records:${row.rid}`, metadata: { kind: row.kind },
          });
          out.candidates.push({
            caseId: makeLivingCaseId(suite, `${fp}:s:${row.rid}`), suite, source: "session-search:records",
            originKind: "prod_distribution_sample", oracleKind: "cross_model_consensus", fingerprint: fp,
            title: `Session distribution slice (${suite})`,
            description: "Recent interactive session distribution sample.",
            group: `living-${suite}-ss-${fp.slice(-6)}`, occurredAt, expectedHealthy: true,
            oracle: { kind: "cross_model_consensus", expectedHealthy: true },
            snapshot: redactObject({ recordId: row.id, kind: row.kind, excerpt: row.snippet.slice(0, 400) }),
          });
          stat.signalsIngested += 1;
          stat.livingCasesCandidate += 1;
        }
      } else if (row.kind === "user" && USER_CORRECTION_RE.test(row.snippet)) {
        const prev = lastAssistantBySource.get(row.source);
        if (prev && atMs >= prev.atMs && atMs - prev.atMs <= FIVE_MIN_MS) {
          const suite: EvolutionSuiteName = /handoff|交接/i.test(row.snippet)
            ? "handoff-continuity"
            : /\$[a-z0-9-]+|skill/i.test(row.snippet)
              ? "skill-routing"
              : "agent-role-prompts";
          const fp = stableFingerprint("ss-l2-neg", [suite, row.source, prev.id]);
          const signal: EvolutionSignalRecord = {
            id: `ss-l2:${row.id}`, source: "session-search:records", suite, fingerprint: fp,
            severity: "p1", isHealthy: false, sourceRevision: null, occurredAt,
            payloadRef: `session-search#records:${row.rid}`,
            metadata: { oracleKind: "implicit_user_feedback", pattern: "session_user_negation", deltaMs: atMs - prev.atMs },
          };
          const title = redactSensitiveText(`Session L2 negation follow-up (${suite})`).slice(0, 140);
          out.signals.push(signal);
          out.issues.push({ signal, failureClass: "session_user_negation", rootCauseKey: `l2-session:${suite}:${fp}`, title, impactScore: 45 });
          out.candidates.push({
            caseId: makeLivingCaseId(suite, fp), suite, source: "session-search:records",
            originKind: "failure_harvest", oracleKind: "implicit_user_feedback", fingerprint: fp, title,
            description: "User negated/corrected assistant reply within 5 minutes in native transcript.",
            group: `living-${suite}-l2-${fp.slice(-8)}`, occurredAt, expectedHealthy: false,
            oracle: { kind: "implicit_user_feedback", expectedHealthy: true, pattern: "session_user_negation" },
            snapshot: redactObject({ assistantRecordId: prev.id, userRecordId: row.id, assistantExcerpt: prev.snippet.slice(0, 350), userExcerpt: row.snippet.slice(0, 350) }),
          });
          stat.signalsIngested += 1;
          stat.issuesUpserted += 1;
          stat.livingCasesCandidate += 1;
          lastAssistantBySource.delete(row.source);
        }
      }
    }

    stat.nextCursor = String(maxRid);
    if (maxRid > prevCursor) out.watermarks.push({ source: "session-search:records", cursor: String(maxRid) });
  } catch (err) {
    stat.error = err instanceof Error ? err.message : String(err);
  } finally {
    db.close();
  }
}

export function harvestActivityAndSessionSearch(
  ledger: EvolutionLedgerStore,
  sources: DiscoveredProductionSources,
  options?: { maxBatchPerSource?: number; nowIso?: string },
): DomainHarvestOutput {
  const maxBatch = options?.maxBatchPerSource ?? 1000;
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const out: DomainHarvestOutput = { stats: [], signals: [], issues: [], candidates: [], watermarks: [] };
  harvestActivityDb(ledger, sources.activityDb, maxBatch, nowIso, out);
  harvestSessionSearchDb(ledger, sources.sessionSearchDb, maxBatch, nowIso, out);
  return out;
}
