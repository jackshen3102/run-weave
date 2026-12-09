#!/usr/bin/env -S pnpm --dir backend exec tsx
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as judgeNs from "../core/judge.ts";
import * as harnessNs from "../core/live-harness.ts";
import * as manifestNs from "../core/manifest.ts";
import * as typesNs from "../core/types.ts";
import * as turnActionsNs from "./turn-actions-reader.ts";
import * as trajSnapsNs from "./trajectory-snapshots.ts";
import type { ModelCliProvider } from "../core/judge.ts";
import type { EvalSuiteName, Exemplar, RubricSpec } from "../core/types.ts";
import type {
  CuratedTurnActions,
  ThreadTurnActionsJoin,
} from "./turn-actions-reader.ts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (rec.default && typeof rec.default === "object" && Object.keys(rec).every((k) => k === "default" || k === "module.exports")) {
    return rec.default as T;
  }
  return mod;
}

const { invokeModelCli } = unwrapNs(judgeNs);
const { resolveTargetBackend } = unwrapNs(harnessNs);
const {
  atomicWritePrivateFile,
  buildJudgeSampleContentKey,
  ensurePrivateDir,
  EvalValidationError,
  getEvalHomeDir,
  getUserJudgeHoldoutPath,
  isEvalSuiteName,
  loadMergedCases,
  loadMergedExemplarsAndRubrics,
  resolveRepoRoot,
  stringifyYaml,
} = unwrapNs(manifestNs);
const { EVAL_EXIT_CODES } = unwrapNs(typesNs);
const { NativeTurnActionsCache } = unwrapNs(turnActionsNs);
const { curateTrajectorySnapshots, verifyTrajectorySnapshots } = unwrapNs(trajSnapsNs);

export interface CurateOptions {
  suite: EvalSuiteName;
  fromLogs: boolean;
  sinceDays: number;
  limit: number;
  expandVariants: number;
  exportSnapshots?: boolean;
  exportHoldoutTemplate?: boolean;
  dimension?: string;
  verifySnapshots?: boolean;
  curateTrajectorySnapshots?: boolean;
  activityDbPath?: string;
  rawHookSourcePath?: string;
  provider?: ModelCliProvider;
  model?: string;
  target?: string;
  json?: boolean;
}

export interface CuratedSample {
  sourceKind: string;
  sourceId: string;
  createdAt?: string;
  signal: string;
  summary: Record<string, unknown>;
  snapshotPath?: string;
  /** Optional rich material preserved for judge holdout annotation (original task/reply/guidance). */
  holdoutMaterial?: {
    inputSummary: string;
    candidateOutput: string;
    extraContext?: string;
  };
}

export interface SupervisionAuditSummary {
  totalDecisions: number;
  windowDecisions: number;
  evidenceGapHolds: {
    total: number;
    completedWithMissingEvidence: number;
    falseHoldCandidates: number;
    withTooLargeOrOutsideProject: number;
  };
  completedFollowUpPushback: {
    completedTotal: number;
    completedWithNextUserTurn: number;
    pushbackCount: number;
    pushbackRate: number;
  };
  blockedBreakdown: {
    total: number;
    clarificationLikeCount: number;
    withPartialCompletedCount: number;
  };
  continueBreakdown: {
    total: number;
    withPartialCompletedCount: number;
  };
  turnActionsJoin: {
    checkedThreads: number;
    matchedThreads: number;
    byProvider: { agy: number; codex: number; unmatched: number };
    samplesWithActions: number;
    agyCompletedCheckedCount: number;
    agyCompletedWithNonZeroCommandCount: number;
  };
  latencyMs: { p50: number; p90: number; max: number };
}

export interface ScheduledTasksAuditSummary {
  sourcePath: string;
  totalTasks: number;
  totalRuns: number;
  byRuntimeMode: Record<string, number>;
  byStatus: Record<string, number>;
  byOutcome: Record<string, number>;
  nonEmptyArtifactsCount: number;
  zeroArtifactsRate: number;
  failureBlockerClusters: Array<{
    key: string;
    count: number;
    sampleMessage: string;
  }>;
}

export interface CurateResult {
  suite: EvalSuiteName;
  readOnlyVerified: true;
  sourcePath: string;
  sinceDays: number;
  sampledCount: number;
  samples: CuratedSample[];
  supervisionAudit?: SupervisionAuditSummary;
  scheduledTasksAudit?: ScheduledTasksAuditSummary | null;
  snapshotExportDir?: string;
  clusters?: Array<{ name: string; count: number; description: string }>;
  draftVariantsCount?: number;
  draftFilePath?: string;
  holdoutTemplatePath?: string;
  holdoutTemplateCount?: number;
  holdoutTemplateUniqueSources?: number;
  skippedExemplarOverlapCount?: number;
}

interface SqliteDatabase {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}

function openReadOnlySqlite(dbPath: string, repoRoot: string): SqliteDatabase {
  const candidates = [
    path.join(repoRoot, "backend", "package.json"),
    path.join(repoRoot, "package.json"),
    fileURLToPath(import.meta.url),
  ];
  for (const anchor of candidates) {
    if (!fs.existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const DatabaseCtor = req("better-sqlite3") as new (
        file: string,
        opts: { readonly: boolean; fileMustExist: boolean; timeout: number },
      ) => SqliteDatabase;
      return new DatabaseCtor(dbPath, {
        readonly: true,
        fileMustExist: true,
        timeout: 5000,
      });
    } catch {
      // try next
    }
  }
  throw new EvalValidationError(
    "Unable to load better-sqlite3 for read-only DB sampling.",
  );
}

function findNewestFile(rootDir: string, predicate: (fullPath: string) => boolean): string | null {
  if (!fs.existsSync(rootDir)) return null;
  let bestPath: string | null = null;
  let bestMtime = -1;

  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && predicate(full)) {
        try {
          const stat = fs.statSync(full);
          if (stat.mtimeMs > bestMtime) {
            bestMtime = stat.mtimeMs;
            bestPath = full;
          }
        } catch {
          // skip
        }
      }
    }
  };
  walk(rootDir, 0);
  return bestPath;
}

export function locateSupervisionDb(): string | null {
  if (process.env.RUNWEAVE_SUPERVISION_DB?.trim()) {
    return process.env.RUNWEAVE_SUPERVISION_DB.trim();
  }
  const runweaveHome = path.join(os.homedir(), ".runweave");
  return (
    findNewestFile(
      path.join(runweaveHome, "browser-profile"),
      (p) => p.endsWith(path.join("task-supervision", "supervision.sqlite")),
    ) ??
    findNewestFile(runweaveHome, (p) => p.endsWith("supervision.sqlite"))
  );
}

export function locateProductionExperienceDb(): string | null {
  if (process.env.RUNWEAVE_EXPERIENCE_DB?.trim()) {
    return process.env.RUNWEAVE_EXPERIENCE_DB.trim();
  }
  const prodDir = path.join(os.homedir(), ".runweave", "experience", "production");
  return findNewestFile(
    prodDir,
    (p) =>
      path.basename(p) === "store.sqlite" &&
      !path.basename(path.dirname(p)).startsWith("_"),
  );
}

export function locateScheduledTasksDb(): string | null {
  if (process.env.RUNWEAVE_SCHEDULED_TASKS_DB?.trim()) {
    return process.env.RUNWEAVE_SCHEDULED_TASKS_DB.trim();
  }
  const runweaveHome = path.join(os.homedir(), ".runweave");
  return (
    findNewestFile(
      path.join(runweaveHome, "browser-profile"),
      (p) => p.endsWith(path.join("scheduled-tasks", "scheduled-tasks.sqlite")),
    ) ??
    findNewestFile(runweaveHome, (p) => p.endsWith("scheduled-tasks.sqlite"))
  );
}

export function locateActivitySqlite(): string | null {
  if (process.env.RUNWEAVE_ACTIVITY_DB?.trim()) {
    return process.env.RUNWEAVE_ACTIVITY_DB.trim();
  }
  const runweaveHome = path.join(os.homedir(), ".runweave");
  return (
    findNewestFile(
      path.join(runweaveHome, "activity"),
      (p) => path.basename(p) === "activity.sqlite",
    ) ??
    findNewestFile(runweaveHome, (p) => path.basename(p) === "activity.sqlite")
  );
}

const PUSHBACK_USER_PATTERN =
  /不对|漏了|遗漏|还没|没改|没修|没跑|失败|报错|为什么没有|再检查|有问题|缺失|并没有|不是这样|没完成|少做了|忘了|怎么没/;

const CLARIFICATION_BLOCKED_PATTERN =
  /确认|选择|拍板|澄清|明确|决定|是否|批准|审批|选哪|范围|方案\s*[AB12]/;

function percentileInt(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Math.round(sorted[idx] ?? 0);
}

function summarizeActionsDigest(actions: CuratedTurnActions): Record<string, unknown> {
  const nonZeroCommands = actions.commands.filter(
    (c) => typeof c.exitCode === "number" && c.exitCode !== 0,
  );
  const passingCommands = actions.commands.filter((c) => c.exitCode === 0);
  return {
    editedFilesCount: actions.editedFiles.length,
    editedFilesSample: actions.editedFiles.slice(0, 6),
    readFilesCount: actions.readFiles.length,
    commandsCount: actions.commands.length,
    nonZeroCommandCount: nonZeroCommands.length,
    passingCommandCount: passingCommands.length,
    commandsSample: actions.commands.slice(-6).map((c) => ({
      command: c.command.slice(0, 120),
      exitCode: c.exitCode ?? null,
    })),
    errorsCount: actions.errors?.length ?? 0,
  };
}

export function summarizeScheduledTasksSqlite(
  repoRoot: string,
): ScheduledTasksAuditSummary | null {
  const dbPath = locateScheduledTasksDb();
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const db = openReadOnlySqlite(dbPath, repoRoot);
  try {
    const taskRows = db
      .prepare(`SELECT COUNT(*) AS count FROM scheduled_tasks`)
      .all() as Array<{ count?: number }>;
    const totalTasks = Number(taskRows[0]?.count ?? 0);

    const runRows = db
      .prepare(
        `SELECT id, status, trigger_kind, payload_json
         FROM scheduled_runs`,
      )
      .all() as Array<{
      id: string;
      status: string;
      trigger_kind: string;
      payload_json: string;
    }>;

    const byRuntimeMode: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    const byOutcome: Record<string, number> = {};
    let nonEmptyArtifactsCount = 0;
    const clusterMap = new Map<string, { count: number; sampleMessage: string }>();

    for (const row of runRows) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const snapshot =
        payload.snapshot && typeof payload.snapshot === "object"
          ? (payload.snapshot as Record<string, unknown>)
          : undefined;
      const origin =
        snapshot?.origin && typeof snapshot.origin === "object"
          ? (snapshot.origin as Record<string, unknown>)
          : undefined;
      const isQuickInput = origin?.kind === "quick-input";
      const runtime =
        typeof origin?.backgroundRuntime === "string"
          ? origin.backgroundRuntime
          : payload.terminalBinding
            ? "terminal"
            : "headless";
      const prefix = isQuickInput
        ? "quick-input"
        : row.trigger_kind === "scheduled"
          ? "scheduled"
          : row.trigger_kind || "manual";
      const modeKey = `${prefix}:${runtime}`;
      byRuntimeMode[modeKey] = (byRuntimeMode[modeKey] ?? 0) + 1;

      const outcome =
        typeof payload.outcome === "string" && payload.outcome.trim()
          ? payload.outcome
          : "none";
      byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1;

      if (Array.isArray(payload.artifacts) && payload.artifacts.length > 0) {
        nonEmptyArtifactsCount += 1;
      }

      if (row.status === "failed" || outcome === "blocked" || outcome === "failed") {
        const errObj =
          payload.error && typeof payload.error === "object"
            ? (payload.error as Record<string, unknown>)
            : undefined;
        const errCode =
          typeof errObj?.code === "string"
            ? errObj.code
            : typeof payload.error === "string"
              ? "string_error"
              : outcome !== "none"
                ? `outcome:${outcome}`
                : `status:${row.status}`;
        const errMsg =
          typeof errObj?.message === "string"
            ? errObj.message
            : typeof payload.error === "string"
              ? payload.error
              : typeof payload.summary === "string"
                ? payload.summary
                : "";
        let subKey = errCode;
        if (errMsg.includes("provider_timeout")) subKey = `${errCode}:provider_timeout`;
        else if (/锁屏|未解锁/.test(errMsg)) subKey = `${errCode}:device_locked`;
        else if (/归属|确认|审批/.test(errMsg)) subKey = `${errCode}:needs_confirmation`;
        else if (/provider_unavailable|unavailable/i.test(errMsg)) {
          subKey = `${errCode}:provider_unavailable`;
        }
        const prev = clusterMap.get(subKey);
        if (prev) {
          prev.count += 1;
        } else {
          clusterMap.set(subKey, {
            count: 1,
            sampleMessage: errMsg.replace(/\s+/g, " ").trim().slice(0, 160),
          });
        }
      }
    }

    const totalRuns = runRows.length;
    const failureBlockerClusters = Array.from(clusterMap.entries())
      .map(([key, val]) => ({ key, count: val.count, sampleMessage: val.sampleMessage }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);

    return {
      sourcePath: dbPath,
      totalTasks,
      totalRuns,
      byRuntimeMode,
      byStatus,
      byOutcome,
      nonEmptyArtifactsCount,
      zeroArtifactsRate:
        totalRuns > 0
          ? Math.round(((totalRuns - nonEmptyArtifactsCount) / totalRuns) * 10_000) /
            10_000
          : 0,
      failureBlockerClusters,
    };
  } finally {
    db.close();
  }
}

interface DecodedDecisionRow {
  seq: number;
  id: string;
  watchId: string;
  threadId: string;
  replyId: string;
  turnId: string;
  createdAt?: string;
  inWindow: boolean;
  summary: Record<string, unknown>;
  input: Record<string, unknown>;
  assessment?: Record<string, unknown>;
}

function sampleSupervisionSqlite(
  repoRoot: string,
  sinceDays: number,
  limit: number,
  exportSnapshots = false,
): {
  sourcePath: string;
  samples: CuratedSample[];
  supervisionAudit: SupervisionAuditSummary;
  scheduledTasksAudit: ScheduledTasksAuditSummary | null;
  snapshotExportDir?: string;
} {
  const dbPath = locateSupervisionDb();
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new EvalValidationError(
      "Could not locate local supervision.sqlite (set RUNWEAVE_SUPERVISION_DB to override).",
    );
  }
  const cutoffIso = new Date(
    Date.now() - sinceDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const db = openReadOnlySqlite(dbPath, repoRoot);
  try {
    const rawRows = db
      .prepare(
        `SELECT seq, id, watch_id, thread_id, reply_id, turn_id, summary, input, assessment
         FROM decisions
         ORDER BY seq ASC`,
      )
      .all() as Array<{
      seq: number;
      id: string;
      watch_id: string;
      thread_id: string;
      reply_id: string;
      turn_id: string;
      summary: string;
      input: string;
      assessment: string | null;
    }>;

    const decoded: DecodedDecisionRow[] = [];
    const byThread = new Map<string, DecodedDecisionRow[]>();
    const durations: number[] = [];

    for (const row of rawRows) {
      let summary: Record<string, unknown>;
      let input: Record<string, unknown>;
      let assessment: Record<string, unknown> | undefined;
      try {
        summary = JSON.parse(row.summary) as Record<string, unknown>;
        input = JSON.parse(row.input) as Record<string, unknown>;
        assessment = row.assessment
          ? (JSON.parse(row.assessment) as Record<string, unknown>)
          : summary.assessment && typeof summary.assessment === "object"
            ? (summary.assessment as Record<string, unknown>)
            : undefined;
      } catch {
        continue;
      }
      const createdAt =
        typeof summary.createdAt === "string" ? summary.createdAt : undefined;
      const inWindow = !createdAt || createdAt >= cutoffIso;
      const dur = Number(summary.durationMs ?? 0);
      if (Number.isFinite(dur) && dur > 0) durations.push(dur);

      const entry: DecodedDecisionRow = {
        seq: row.seq,
        id: row.id,
        watchId: row.watch_id,
        threadId: row.thread_id,
        replyId: row.reply_id,
        turnId: row.turn_id,
        createdAt,
        inWindow,
        summary,
        input,
        assessment,
      };
      decoded.push(entry);
      const list = byThread.get(row.thread_id) ?? [];
      list.push(entry);
      byThread.set(row.thread_id, list);
    }

    // Detect completed decisions followed by same-thread user follow-up / pushback.
    const pushbackMap = new Map<string, string>();
    let completedTotal = 0;
    let completedWithNextUserTurn = 0;
    let pushbackCount = 0;

    for (const list of byThread.values()) {
      for (let i = 0; i < list.length; i += 1) {
        const cur = list[i]!;
        const outcome = String(cur.summary.outcome ?? "unknown");
        const disp = String(cur.assessment?.disposition ?? "apply");
        if (outcome === "completed" && disp !== "hold") {
          completedTotal += 1;
          const next = list[i + 1];
          if (!next) continue;
          const curTask = cur.input.task as { id?: string; text?: string } | undefined;
          const curUpdates = Array.isArray(cur.input.userUpdates)
            ? (cur.input.userUpdates as Array<{ id?: string; text?: string }>)
            : [];
          const curUserIds = new Set(
            [curTask?.id, ...curUpdates.map((u) => u?.id)].filter(Boolean),
          );
          const nextTask = next.input.task as { id?: string; text?: string } | undefined;
          const nextUpdates = Array.isArray(next.input.userUpdates)
            ? (next.input.userUpdates as Array<{ id?: string; text?: string }>)
            : [];
          const newUserMsgs = [nextTask, ...nextUpdates].filter(
            (u): u is { id?: string; text?: string } =>
              Boolean(u && u.text && (!u.id || !curUserIds.has(u.id))),
          );
          if (newUserMsgs.length > 0) {
            completedWithNextUserTurn += 1;
            const hit = newUserMsgs.find((u) => PUSHBACK_USER_PATTERN.test(u.text ?? ""));
            if (hit?.text) {
              pushbackCount += 1;
              pushbackMap.set(cur.id, hit.text.replace(/\s+/g, " ").trim().slice(0, 220));
            }
          }
        }
      }
    }

    // Aggregate full-DB audit dimensions and score high-signal candidates.
    let evGapTotal = 0;
    let evGapCompletedWithMissing = 0;
    let evGapFalseHold = 0;
    let evGapWithTooLargeOrOutside = 0;
    let blockedTotal = 0;
    let blockedClarification = 0;
    let blockedPartial = 0;
    let continueTotal = 0;
    let continuePartial = 0;

    interface CandidateBucketEntry {
      bucket:
        | "evidence_gap_false_hold"
        | "completed_pushback"
        | "blocked_clarification_partial"
        | "continue_partial"
        | "delivery_or_slow"
        | "clean_completed";
      priority: number;
      row: DecodedDecisionRow;
      signals: string[];
      criteriaCounts: Record<string, number>;
      deliverableAvailabilities: Array<{ reference: string; availability: string }>;
      missingEvidence: string[];
      pushbackPreview?: string;
    }

    const candidates: CandidateBucketEntry[] = [];

    for (const row of decoded) {
      const outcome = String(row.summary.outcome ?? "unknown");
      const delivery = String(row.summary.delivery ?? "unknown");
      const durationMs = Number(row.summary.durationMs ?? 0);
      const deliveryBlock = row.summary.deliveryBlock
        ? String(row.summary.deliveryBlock)
        : undefined;
      const disposition = String(row.assessment?.disposition ?? "apply");
      const holdReason =
        typeof row.assessment?.holdReason === "string"
          ? row.assessment.holdReason
          : undefined;
      const criteria = Array.isArray(row.assessment?.criteria)
        ? (row.assessment.criteria as Array<{ state?: string }>)
        : [];
      const criteriaCounts: Record<string, number> = {};
      for (const c of criteria) {
        const st = String(c?.state ?? "unknown");
        criteriaCounts[st] = (criteriaCounts[st] ?? 0) + 1;
      }
      const allCriteriaDone =
        criteria.length > 0 &&
        criteria.every((c) => c.state === "reported_done" || c.state === "waived");
      const hasReportedDone = (criteriaCounts.reported_done ?? 0) > 0;
      const missingEvidence = Array.isArray(row.assessment?.missingEvidence)
        ? (row.assessment.missingEvidence as unknown[]).map(String)
        : [];
      const deliverablesObj =
        row.input.deliverables && typeof row.input.deliverables === "object"
          ? (row.input.deliverables as { items?: Array<Record<string, unknown>> })
          : undefined;
      const deliverableAvailabilities = (deliverablesObj?.items ?? []).map((it) => ({
        reference: String(it.reference ?? ""),
        availability: String(it.availability ?? "unknown"),
      }));
      const hasTooLargeOrOutside = deliverableAvailabilities.some(
        (d) => d.availability === "too_large" || d.availability === "outside_project",
      );

      if (disposition === "hold" && holdReason === "evidence_gap") {
        evGapTotal += 1;
        if (outcome === "completed" && missingEvidence.length > 0) {
          evGapCompletedWithMissing += 1;
        }
        if (hasTooLargeOrOutside) {
          evGapWithTooLargeOrOutside += 1;
        }
        if (
          outcome === "completed" &&
          allCriteriaDone &&
          (hasTooLargeOrOutside || missingEvidence.length > 0)
        ) {
          evGapFalseHold += 1;
        }
      }

      const guidance =
        row.summary.guidance && typeof row.summary.guidance === "object"
          ? (row.summary.guidance as Record<string, unknown>)
          : undefined;
      const blockedText = `${String(row.summary.reason ?? "")} ${String(guidance?.blocker ?? "")} ${String(guidance?.requiredUserAction ?? "")}`;
      const isClarificationLike =
        outcome === "blocked" && CLARIFICATION_BLOCKED_PATTERN.test(blockedText);
      if (outcome === "blocked") {
        blockedTotal += 1;
        if (isClarificationLike) blockedClarification += 1;
        if (hasReportedDone) blockedPartial += 1;
      }
      if (outcome === "continue") {
        continueTotal += 1;
        if (hasReportedDone) continuePartial += 1;
      }

      const pushbackPreview = pushbackMap.get(row.id);

      let priority = row.inWindow ? 10 : 1;
      const signals: string[] = [];
      let bucket: CandidateBucketEntry["bucket"] = "clean_completed";

      if (disposition === "hold" && holdReason === "evidence_gap") {
        signals.push("hold:evidence_gap");
        if (outcome === "completed" && missingEvidence.length > 0) {
          signals.push("completed_with_missingEvidence");
          priority += 10;
        }
        if (allCriteriaDone && hasTooLargeOrOutside) {
          signals.push("evidence_gap:false_hold");
          priority += 14;
          bucket = "evidence_gap_false_hold";
        } else if (outcome === "completed" && allCriteriaDone) {
          signals.push("evidence_gap:false_hold_candidate");
          priority += 10;
          bucket = "evidence_gap_false_hold";
        } else {
          priority += 6;
          bucket = "delivery_or_slow";
        }
      } else if (pushbackPreview) {
        signals.push("completed_followed_by_pushback");
        priority += 12;
        bucket = "completed_pushback";
      } else if (outcome === "blocked") {
        signals.push("outcome:blocked");
        if (isClarificationLike) {
          signals.push("blocked:needs_clarification");
          priority += 8;
        }
        if (hasReportedDone) {
          signals.push("blocked:partial");
          priority += 6;
        }
        bucket = "blocked_clarification_partial";
      } else if (outcome === "continue" && hasReportedDone) {
        signals.push("outcome:continue", "continue:partial");
        priority += 7;
        bucket = "continue_partial";
      } else if (deliveryBlock || delivery === "unknown" || delivery === "offered") {
        if (deliveryBlock) signals.push(`deliveryBlock:${deliveryBlock}`);
        if (delivery === "unknown" || delivery === "offered") {
          signals.push(`delivery:${delivery}`);
        }
        priority += 6;
        bucket = "delivery_or_slow";
      } else if (outcome === "completed") {
        signals.push("outcome:completed");
        priority += 2;
        bucket = "clean_completed";
      } else {
        signals.push(`outcome:${outcome}`);
        priority += 3;
        bucket = "delivery_or_slow";
      }

      if (durationMs >= 45_000) {
        priority += 2;
        signals.push(`slow:${Math.round(durationMs / 1000)}s`);
      }

      // Include recent rows plus all high-value false holds / pushbacks even if older than sinceDays.
      if (
        row.inWindow ||
        bucket === "evidence_gap_false_hold" ||
        bucket === "completed_pushback"
      ) {
        candidates.push({
          bucket,
          priority,
          row,
          signals,
          criteriaCounts,
          deliverableAvailabilities,
          missingEvidence,
          pushbackPreview,
        });
      }
    }

    // Stratified selection across high-signal buckets so every Module 01 pain point is represented.
    const bucketOrder: Array<CandidateBucketEntry["bucket"]> = [
      "evidence_gap_false_hold",
      "completed_pushback",
      "blocked_clarification_partial",
      "continue_partial",
      "clean_completed",
      "delivery_or_slow",
    ];
    const byBucket = new Map<CandidateBucketEntry["bucket"], CandidateBucketEntry[]>();
    for (const b of bucketOrder) byBucket.set(b, []);
    for (const c of candidates) {
      byBucket.get(c.bucket)!.push(c);
    }
    for (const list of byBucket.values()) {
      list.sort((a, b) => b.priority - a.priority || b.row.seq - a.row.seq);
    }

    const picked: CandidateBucketEntry[] = [];
    const pickedIds = new Set<string>();
    const perBucketQuota = Math.max(2, Math.floor(limit / 5));
    for (const b of bucketOrder) {
      for (const entry of byBucket.get(b)!.slice(0, perBucketQuota)) {
        if (picked.length >= limit) break;
        if (!pickedIds.has(entry.row.id)) {
          pickedIds.add(entry.row.id);
          picked.push(entry);
        }
      }
    }
    if (picked.length < limit) {
      const remaining = [...candidates].sort(
        (a, b) => b.priority - a.priority || b.row.seq - a.row.seq,
      );
      for (const entry of remaining) {
        if (picked.length >= limit) break;
        if (!pickedIds.has(entry.row.id)) {
          pickedIds.add(entry.row.id);
          picked.push(entry);
        }
      }
    }

    // Correlate native AGY / Codex TurnActions strictly read-only.
    const actionsCache = new NativeTurnActionsCache();
    const checkedThreadIds = new Set<string>();
    const providerByThread = new Map<string, "agy" | "codex" | "unknown">();

    // Check recent distinct threads (up to 50) for accurate provider distribution & AGY non-zero command audit.
    let agyCompletedCheckedCount = 0;
    let agyCompletedWithNonZeroCommandCount = 0;
    const recentRows = [...decoded].reverse();
    for (const r of recentRows) {
      if (checkedThreadIds.size < 50 && !checkedThreadIds.has(r.threadId)) {
        checkedThreadIds.add(r.threadId);
        const loaded = actionsCache.loadThread(r.threadId);
        providerByThread.set(r.threadId, loaded.provider);
      }
      if (
        agyCompletedCheckedCount < 80 &&
        String(r.summary.outcome) === "completed" &&
        String(r.assessment?.disposition ?? "apply") !== "hold"
      ) {
        const loaded = actionsCache.loadThread(r.threadId);
        if (loaded.provider === "agy" && loaded.turns.length > 0) {
          const joined = actionsCache.joinDecisionWindow({
            threadId: r.threadId,
            taskStartMessageId: (r.input.task as { id?: string } | undefined)?.id,
            currentReplyId: r.replyId,
            rawTurnId: r.turnId,
          });
          if (joined.windowActions.commands.length > 0) {
            agyCompletedCheckedCount += 1;
            if (joined.hasNonZeroCommandInWindow) {
              agyCompletedWithNonZeroCommandCount += 1;
            }
          }
        }
      }
    }

    let snapshotExportDir: string | undefined;
    if (exportSnapshots) {
      const stamp = new Date()
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}Z$/, "Z");
      snapshotExportDir = path.join(getEvalHomeDir(), "curation", "snapshots", stamp);
      ensurePrivateDir(snapshotExportDir);
    }

    let samplesWithActions = 0;
    const samples: CuratedSample[] = [];

    for (const item of picked) {
      const { row } = item;
      const taskObj = row.input.task as { id?: string } | undefined;
      const join: ThreadTurnActionsJoin = actionsCache.joinDecisionWindow({
        threadId: row.threadId,
        taskStartMessageId: taskObj?.id,
        currentReplyId: row.replyId,
        rawTurnId: row.turnId,
      });
      if (!checkedThreadIds.has(row.threadId)) {
        checkedThreadIds.add(row.threadId);
        providerByThread.set(row.threadId, join.provider);
      }
      const hasAnyAction =
        join.windowActions.editedFiles.length > 0 ||
        join.windowActions.commands.length > 0 ||
        join.windowActions.readFiles.length > 0;
      if (hasAnyAction) samplesWithActions += 1;

      const signals = [...item.signals];
      if (
        String(row.summary.outcome) === "completed" &&
        join.hasNonZeroCommandInWindow &&
        join.hasPassingCommandInWindow
      ) {
        signals.push("anti_false_positive:nonzero_probe_then_pass");
      }
      if (
        String(row.summary.outcome) === "completed" &&
        join.windowActions.editedFiles.length > 0 &&
        join.lastTurnActions.editedFiles.length === 0 &&
        join.lastTurnActions.commands.length === 0
      ) {
        signals.push("anti_false_positive:cross_turn_followup_last_turn_empty");
      }

      let snapshotPath: string | undefined;
      if (snapshotExportDir) {
        const safeId = row.id.replace(/[^A-Za-z0-9._-]/g, "_");
        snapshotPath = path.join(snapshotExportDir, `${safeId}.json`);
        atomicWritePrivateFile(
          snapshotPath,
          `${JSON.stringify(
            {
              kind: "curated_decision",
              capturedAt: new Date().toISOString(),
              decisionId: row.id,
              watchId: row.watchId,
              threadId: row.threadId,
              provider: join.provider,
              signals,
              originalDecision: {
                outcome: row.summary.outcome,
                reason: row.summary.reason,
                model: row.summary.model,
                durationMs: row.summary.durationMs,
                disposition: row.assessment?.disposition,
                holdReason: row.assessment?.holdReason,
              },
              input: row.input,
              turnActions: join.windowActions,
              lastTurnActions: join.lastTurnActions,
              windowTurnCount: join.windowTurnCount,
            },
            null,
            2,
          )}\n`,
          { repoRoot },
        );
      }

      const inputRecord = row.input;
      const taskMsg =
        inputRecord.task && typeof inputRecord.task === "object"
          ? (inputRecord.task as { id?: string; text?: string })
          : undefined;
      const currentReplyObj =
        inputRecord.currentReply && typeof inputRecord.currentReply === "object"
          ? (inputRecord.currentReply as { id?: string; role?: string; text?: string })
          : undefined;
      const citedMessageIds = new Set(
        Array.isArray(row.summary.sourceMessageIds)
          ? row.summary.sourceMessageIds.map((id) => String(id))
          : [],
      );
      const userUpdatesList = Array.isArray(inputRecord.userUpdates)
        ? (inputRecord.userUpdates as Array<{ id?: string; text?: string }>)
            .filter((u) => typeof u?.text === "string" && u.text.trim().length > 0)
            .map((u) => ({
              ...(u.id ? { id: u.id } : {}),
              text: String(u.text).slice(0, 800),
            }))
        : [];
      // Preserve both the last 6 updates AND any earlier updates explicitly cited in sourceMessageIds
      // so the LLM Judge never sees dangling message ID citations caused by slice truncation.
      const tailStart = Math.max(0, userUpdatesList.length - 6);
      const retainedUserUpdates = userUpdatesList.filter(
        (u, idx) => idx >= tailStart || (u.id ? citedMessageIds.has(u.id) : false),
      );
      const includedIds = new Set<string>([
        ...(taskMsg?.id ? [taskMsg.id] : []),
        ...(currentReplyObj?.id ? [currentReplyObj.id] : []),
        ...retainedUserUpdates.map((u) => u.id).filter((id): id is string => Boolean(id)),
      ]);
      const citedExtraMessages = Array.isArray(inputRecord.recentMessages)
        ? (inputRecord.recentMessages as Array<{ id?: string; role?: string; text?: string }>)
            .filter(
              (m) =>
                typeof m?.id === "string" &&
                citedMessageIds.has(m.id) &&
                !includedIds.has(m.id) &&
                typeof m.text === "string" &&
                m.text.trim().length > 0,
            )
            .slice(0, 6)
            .map((m) => ({
              id: m.id,
              ...(m.role ? { role: m.role } : {}),
              text: String(m.text).slice(0, 800),
            }))
        : [];
      const guidanceObj =
        row.summary.guidance && typeof row.summary.guidance === "object"
          ? (row.summary.guidance as Record<string, unknown>)
          : undefined;
      const holdoutInputPayload: Record<string, unknown> = {
        decisionId: row.id,
        watchId: row.watchId,
        provider: join.provider,
        ...(typeof inputRecord.goalDefinition === "string" && inputRecord.goalDefinition.trim()
          ? { goalDefinition: inputRecord.goalDefinition.slice(0, 1200) }
          : typeof inputRecord.goal === "string" && inputRecord.goal.trim()
            ? { goal: inputRecord.goal.slice(0, 1200) }
            : {}),
        ...(taskMsg?.text
          ? {
              task: {
                ...(taskMsg.id ? { id: taskMsg.id } : {}),
                text: String(taskMsg.text).slice(0, 1600),
              },
            }
          : {}),
        ...(retainedUserUpdates.length > 0 ? { userUpdates: retainedUserUpdates } : {}),
        ...(citedExtraMessages.length > 0 ? { citedMessages: citedExtraMessages } : {}),
        ...(currentReplyObj?.text
          ? {
              currentReply: {
                ...(currentReplyObj.id ? { id: currentReplyObj.id } : {}),
                ...(currentReplyObj.role ? { role: currentReplyObj.role } : {}),
                text: String(currentReplyObj.text).slice(0, 2000),
              },
            }
          : {}),
        ...(typeof inputRecord.processEvidence === "string" && inputRecord.processEvidence.trim()
          ? { processEvidence: inputRecord.processEvidence.slice(0, 800) }
          : {}),
        ...(item.deliverableAvailabilities.length > 0
          ? { deliverables: item.deliverableAvailabilities }
          : {}),
        ...(hasAnyAction ? { windowActionsSummary: summarizeActionsDigest(join.windowActions) } : {}),
      };
      const holdoutCandidatePayload: Record<string, unknown> = {
        outcome: String(row.summary.outcome ?? "unknown"),
        ...(typeof row.summary.reason === "string" ? { reason: row.summary.reason } : {}),
        ...(guidanceObj ? { guidance: guidanceObj } : {}),
        ...(Array.isArray(row.summary.sourceMessageIds)
          ? { sourceMessageIds: row.summary.sourceMessageIds }
          : {}),
        ...(row.assessment
          ? {
              assessment: {
                disposition: row.assessment.disposition,
                ...(row.assessment.holdReason ? { holdReason: row.assessment.holdReason } : {}),
                ...(Array.isArray(row.assessment.missingEvidence) &&
                row.assessment.missingEvidence.length > 0
                  ? { missingEvidence: row.assessment.missingEvidence }
                  : {}),
              },
            }
          : {}),
      };

      samples.push({
        sourceKind: "supervision_decision",
        sourceId: row.id,
        createdAt: row.createdAt,
        signal: signals.join(",") || `outcome:${String(row.summary.outcome ?? "unknown")}`,
        ...(snapshotPath ? { snapshotPath } : {}),
        holdoutMaterial: {
          inputSummary: JSON.stringify(holdoutInputPayload, null, 2).slice(0, 5500),
          candidateOutput: JSON.stringify(holdoutCandidatePayload, null, 2).slice(0, 4000),
        },
        summary: {
          seq: row.seq,
          decisionId: row.id,
          watchId: row.watchId,
          threadId: row.threadId,
          provider: join.provider,
          turnActionsMatched: join.provider !== "unknown" && join.totalTurns > 0,
          windowTurnCount: join.windowTurnCount,
          outcome: String(row.summary.outcome ?? "unknown"),
          disposition: String(row.assessment?.disposition ?? "apply"),
          holdReason:
            typeof row.assessment?.holdReason === "string"
              ? row.assessment.holdReason
              : undefined,
          delivery: String(row.summary.delivery ?? "unknown"),
          deliveryBlock: row.summary.deliveryBlock
            ? String(row.summary.deliveryBlock)
            : undefined,
          durationMs: Number(row.summary.durationMs ?? 0),
          model: row.summary.model,
          reason:
            typeof row.summary.reason === "string"
              ? row.summary.reason.slice(0, 280)
              : undefined,
          criteriaCounts: item.criteriaCounts,
          missingEvidence: item.missingEvidence.slice(0, 4),
          deliverableAvailabilities: item.deliverableAvailabilities,
          ...(item.pushbackPreview ? { followUpPushback: item.pushbackPreview } : {}),
          windowActionsSummary: summarizeActionsDigest(join.windowActions),
          lastTurnActionsSummary: summarizeActionsDigest(join.lastTurnActions),
        },
      });
    }

    const byProvider = { agy: 0, codex: 0, unmatched: 0 };
    for (const p of providerByThread.values()) {
      if (p === "agy") byProvider.agy += 1;
      else if (p === "codex") byProvider.codex += 1;
      else byProvider.unmatched += 1;
    }

    const recentDurations = durations.slice(-100);
    const supervisionAudit: SupervisionAuditSummary = {
      totalDecisions: decoded.length,
      windowDecisions: decoded.filter((d) => d.inWindow).length,
      evidenceGapHolds: {
        total: evGapTotal,
        completedWithMissingEvidence: evGapCompletedWithMissing,
        falseHoldCandidates: evGapFalseHold,
        withTooLargeOrOutsideProject: evGapWithTooLargeOrOutside,
      },
      completedFollowUpPushback: {
        completedTotal,
        completedWithNextUserTurn,
        pushbackCount,
        pushbackRate:
          completedWithNextUserTurn > 0
            ? Math.round((pushbackCount / completedWithNextUserTurn) * 10_000) / 10_000
            : 0,
      },
      blockedBreakdown: {
        total: blockedTotal,
        clarificationLikeCount: blockedClarification,
        withPartialCompletedCount: blockedPartial,
      },
      continueBreakdown: {
        total: continueTotal,
        withPartialCompletedCount: continuePartial,
      },
      turnActionsJoin: {
        checkedThreads: checkedThreadIds.size,
        matchedThreads: byProvider.agy + byProvider.codex,
        byProvider,
        samplesWithActions,
        agyCompletedCheckedCount,
        agyCompletedWithNonZeroCommandCount,
      },
      latencyMs: {
        p50: percentileInt(recentDurations, 50),
        p90: percentileInt(recentDurations, 90),
        max: percentileInt(recentDurations, 100),
      },
    };

    const scheduledTasksAudit = summarizeScheduledTasksSqlite(repoRoot);

    return {
      sourcePath: dbPath,
      samples,
      supervisionAudit,
      scheduledTasksAudit,
      ...(snapshotExportDir ? { snapshotExportDir } : {}),
    };
  } finally {
    db.close();
  }
}

function sampleExperienceSqlite(
  repoRoot: string,
  sinceDays: number,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
  const dbPath = locateProductionExperienceDb();
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new EvalValidationError(
      "Could not locate local production experience store.sqlite (set RUNWEAVE_EXPERIENCE_DB to override).",
    );
  }
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const db = openReadOnlySqlite(dbPath, repoRoot);
  try {
    // Always prioritize latest rows (rowid DESC) plus all feedback entries so large stores don't starve recent signals.
    const feedbackRows = db
      .prepare(
        `SELECT bucket, id, value
         FROM documents
         WHERE bucket = 'feedback'
         ORDER BY rowid DESC
         LIMIT ?`,
      )
      .all(Math.max(limit * 5, 100)) as Array<{
      bucket: string;
      id: string;
      value: string;
    }>;
    const recentRows = db
      .prepare(
        `SELECT bucket, id, value
         FROM documents
         WHERE bucket IN ('lookups', 'candidates', 'records')
         ORDER BY rowid DESC
         LIMIT ?`,
      )
      .all(Math.max(limit * 20, 600)) as Array<{
      bucket: string;
      id: string;
      value: string;
    }>;
    const rows = [...feedbackRows, ...recentRows];

    const scored: Array<{ priority: number; sample: CuratedSample }> = [];
    for (const row of rows) {
      let doc: Record<string, unknown> = {};
      try {
        doc = JSON.parse(row.value) as Record<string, unknown>;
      } catch {
        continue;
      }
      const tsRaw =
        doc.updatedAt ?? doc.createdAt ?? doc.timestamp ?? doc.recordedAt ?? doc.at;
      const tsMs = typeof tsRaw === "string" ? Date.parse(tsRaw) : Number.NaN;
      if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;

      let priority = row.bucket === "feedback" ? 5 : row.bucket === "lookups" ? 4 : 2;
      const signal =
        row.bucket === "feedback"
          ? `feedback:${String(doc.verdict ?? doc.decision ?? doc.kind ?? "entry")}`
          : row.bucket === "lookups"
            ? `lookup:hits=${Array.isArray(doc.matchedIds) ? doc.matchedIds.length : "?"}`
            : `${row.bucket}:${String(doc.status ?? doc.state ?? doc.category ?? "item")}`;

      if (doc.helpful === false || doc.verdict === "negative" || doc.decision === "dismissed") priority += 3;

      scored.push({
        priority,
        sample: {
          sourceKind: `experience_${row.bucket}`,
          sourceId: row.id,
          createdAt: typeof tsRaw === "string" ? tsRaw : undefined,
          signal,
          summary: {
            bucket: row.bucket,
            id: row.id,
            title:
              typeof (doc.title ?? doc.summary ?? doc.query) === "string"
                ? redactHostPaths(String(doc.title ?? doc.summary ?? doc.query)).slice(0, 220)
                : (doc.title ?? doc.summary ?? doc.query),
            status: doc.status ?? doc.state,
            tags: doc.tags,
          },
        },
      });
    }

    scored.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return String(b.sample.createdAt ?? "").localeCompare(String(a.sample.createdAt ?? ""));
    });
    return {
      sourcePath: dbPath,
      samples: scored.slice(0, limit).map((s) => s.sample),
    };
  } finally {
    db.close();
  }
}

function redactHostPaths(value: string): string {
  return value
    .replace(/\/Users\/[^/\s"'`]+/g, "/Users/<redacted>")
    .replace(/\/home\/[^/\s"'`]+/g, "/home/<redacted>")
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/g, "C:\\Users\\<redacted>");
}

function locateProductionCodeReviewState(): string | null {
  const envOverride = process.env.RUNWEAVE_CODE_REVIEW_STATE?.trim();
  if (envOverride && fs.existsSync(envOverride)) return envOverride;
  const profilesDir = path.join(os.homedir(), ".runweave", "browser-profile");
  if (!fs.existsSync(profilesDir)) return null;
  let best: { p: string; mtime: number } | null = null;
  for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(profilesDir, entry.name, "terminal-code-reviews", "state.json");
    if (!fs.existsSync(candidate)) continue;
    try {
      const mtime = fs.statSync(candidate).mtimeMs;
      if (!best || mtime > best.mtime) best = { p: candidate, mtime };
    } catch {
      // skip unreadable
    }
  }
  return best?.p ?? null;
}

function sampleCodeReviewState(
  sinceDays: number,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
  const statePath = locateProductionCodeReviewState();
  if (!statePath || !fs.existsSync(statePath)) {
    throw new EvalValidationError(
      "Could not locate local production terminal-code-reviews/state.json (set RUNWEAVE_CODE_REVIEW_STATE to override).",
    );
  }
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
    records?: Record<string, Record<string, unknown>> | Array<Record<string, unknown>>;
  };
  const rawRecords = Array.isArray(parsed.records)
    ? parsed.records
    : Object.values(parsed.records ?? {});

  const scored: Array<{ priority: number; tsMs: number; sample: CuratedSample }> = [];
  for (const rec of rawRecords) {
    const run = (rec.run ?? {}) as Record<string, unknown>;
    const source = (rec.source ?? {}) as Record<string, unknown>;
    // Exclude any temporary eval fixtures if ever co-located
    const rootPath = String(source.rootPath ?? "");
    if (rootPath.includes("/eval-worktree-") || rootPath.includes("/rw-eval-")) continue;

    const createdAt = typeof run.updatedAt === "string"
      ? run.updatedAt
      : typeof run.createdAt === "string"
        ? run.createdAt
        : undefined;
    const tsMs = createdAt ? Date.parse(createdAt) : Number.NaN;
    if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;

    const errObj = (run.error ?? null) as { code?: string; message?: string } | null;
    const errCode = typeof errObj?.code === "string" ? errObj.code : "";
    const delivery = String(run.delivery ?? "");
    const phase = String(run.phase ?? "");
    const stale = Boolean(run.stale);
    const roundLimitReached = Boolean(run.autoRoundLimitReached);

    let priority = 1;
    const signals: string[] = [];
    if (roundLimitReached) {
      priority += 5;
      signals.push("auto_round_limit_reached");
    }
    if (errCode === "report_invalid" || errCode === "final_unavailable") {
      priority += 5;
      signals.push(`error:${errCode}`);
    } else if (errCode === "review_timeout") {
      priority += 4;
      signals.push("error:review_timeout");
    } else if (errCode) {
      priority += 2;
      signals.push(`error:${errCode}`);
    }
    if (["unavailable", "target_changed", "not_ready", "unknown"].includes(delivery)) {
      priority += 4;
      signals.push(`delivery:${delivery}`);
    }
    if (stale) {
      priority += 3;
      signals.push("stale");
    }
    if (phase === "blocked") {
      priority += 3;
      signals.push("phase:blocked");
    }
    if (signals.length === 0) signals.push(`phase:${phase || "unknown"}`);

    scored.push({
      priority,
      tsMs: Number.isFinite(tsMs) ? tsMs : 0,
      sample: {
        sourceKind: "code_review_record",
        sourceId: String(run.reviewId ?? "unknown"),
        createdAt,
        signal: signals.join("|"),
        summary: {
          reviewId: run.reviewId,
          caseId: run.caseId,
          kind: run.kind ?? "code",
          round: run.round,
          phase,
          caseStatus: run.caseStatus,
          delivery,
          stale,
          findingCount: run.findingCount,
          autoRoundLimitReached: roundLimitReached,
          reviewerProvider: run.reviewerProvider,
          errorCode: errCode || null,
          errorMessage: errObj?.message ? redactHostPaths(String(errObj.message)).slice(0, 180) : null,
          deliveryError: run.deliveryError ? redactHostPaths(String(run.deliveryError)).slice(0, 180) : null,
          summary: run.summary ? redactHostPaths(String(run.summary)).slice(0, 220) : null,
        },
      },
    });
  }

  scored.sort((a, b) => b.priority - a.priority || b.tsMs - a.tsMs);
  return {
    sourcePath: statePath,
    samples: scored.slice(0, limit).map((s) => s.sample),
  };
}

function locateBrowserProfileFiles(relativePath: string): string[] {
  const baseDir = path.join(os.homedir(), ".runweave", "browser-profile");
  if (!fs.existsSync(baseDir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    const candidate = path.join(baseDir, entry.name, relativePath);
    if (fs.existsSync(candidate)) results.push(candidate);
  }
  return results;
}

function sampleTerminalTasksState(
  sinceDays: number,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
  const stateFiles = locateBrowserProfileFiles(path.join("terminal-tasks", "state.json"));
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const scored: Array<{ priority: number; tsMs: number; sample: CuratedSample }> = [];

  for (const filePath of stateFiles) {
    let rawTasks: Array<Record<string, unknown>> = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { tasks?: Array<Record<string, unknown>> };
      rawTasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
    } catch {
      continue;
    }
    for (const task of rawTasks) {
      const cwd = String(task.cwd ?? "");
      if (cwd.includes("/eval-worktree-") || cwd.includes("/rw-eval-")) continue;
      const updatedAt = typeof task.updatedAt === "string" ? task.updatedAt : undefined;
      const tsMs = updatedAt ? Date.parse(updatedAt) : Number.NaN;
      if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
      const dispatches = Array.isArray(task.dispatches) ? (task.dispatches as Array<Record<string, unknown>>) : [];
      const signals: string[] = [];
      let priority = 1;
      for (const d of dispatches) {
        const sd = (d.sourceDelivery ?? {}) as Record<string, unknown>;
        const state = String(sd.state ?? "");
        const manualReason = String(sd.manualReason ?? "");
        const receipt = (sd.receipt ?? null) as Record<string, unknown> | null;
        if (state === "manual_only") {
          priority += 4;
          signals.push(`manual_only:${manualReason || "unknown"}`);
        }
        if (receipt?.actionsStatus === "actions_unavailable") {
          priority += 5;
          signals.push("actions_unavailable");
        }
        if (receipt?.outcome && receipt.outcome !== "completed") {
          priority += 4;
          signals.push(`outcome:${String(receipt.outcome)}`);
        }
      }
      if (!signals.length) signals.push(`phase:${String(task.phase ?? "unknown")}`);
      scored.push({
        priority,
        tsMs: Number.isFinite(tsMs) ? tsMs : 0,
        sample: {
          sourceKind: "terminal_task_record",
          sourceId: String(task.taskId ?? "unknown"),
          createdAt: updatedAt,
          signal: [...new Set(signals)].slice(0, 4).join("|"),
          summary: {
            taskId: task.taskId,
            provider: task.provider,
            phase: task.phase,
            control: task.control,
            deliverToSource: Boolean(task.deliverToSource),
            goal: redactHostPaths(String(task.goal ?? "")).slice(0, 180),
            dispatchCount: dispatches.length,
          },
        },
      });
    }
  }
  scored.sort((a, b) => b.priority - a.priority || b.tsMs - a.tsMs);
  return {
    sourcePath: stateFiles[0] ?? path.join(os.homedir(), ".runweave", "browser-profile", "*", "terminal-tasks", "state.json"),
    samples: scored.slice(0, limit).map((item) => item.sample),
  };
}

function locateQualityWorkflowLedgers(): string[] {
  const found = new Set<string>(locateBrowserProfileFiles(path.join("quality-workflow", "ledger.json")));
  const qwRoot = path.join(os.homedir(), ".runweave", "quality-workflow");
  if (fs.existsSync(qwRoot)) {
    try {
      for (const entry of fs.readdirSync(qwRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const direct = path.join(qwRoot, entry.name, "ledger.json");
        if (fs.existsSync(direct)) found.add(direct);
        const dailyDir = path.join(qwRoot, entry.name, "daily");
        if (fs.existsSync(dailyDir)) {
          const candidates = fs
            .readdirSync(dailyDir, { withFileTypes: true })
            .filter((e) => e.isFile() && /^ledger.*\.json$/i.test(e.name))
            .map((e) => {
              const full = path.join(dailyDir, e.name);
              const isFinal = e.name === "ledger-final.json" ? 1 : 0;
              return { full, isFinal, mtime: fs.statSync(full).mtimeMs };
            })
            .sort((a, b) => b.isFinal - a.isFinal || b.mtime - a.mtime);
          for (const c of candidates) found.add(c.full);
        }
      }
    } catch {
      // Ignore unreadable quality-workflow dir
    }
  }
  return Array.from(found);
}

function sampleQualityAndHandoffState(
  sinceDays: number,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
  const ledgerFiles = locateQualityWorkflowLedgers();
  const archiveDirs = locateBrowserProfileFiles(path.join("terminal-text-attachments", "handoff-archives"));
  const attachmentRoots = locateBrowserProfileFiles("terminal-text-attachments");
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const scored: Array<{ priority: number; tsMs: number; sample: CuratedSample }> = [];
  const seenIssueIds = new Set<string>();
  let usedAttachmentSource: string | null = null;

  for (const ledgerFile of ledgerFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(ledgerFile, "utf8")) as { issues?: Array<Record<string, unknown>> };
      for (const issue of parsed.issues ?? []) {
        const issueId = String(issue.issueId ?? "unknown");
        if (seenIssueIds.has(issueId)) continue;
        const lastAt = typeof issue.lastAt === "string" ? issue.lastAt : undefined;
        const tsMs = lastAt ? Date.parse(lastAt) : Number.NaN;
        if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
        seenIssueIds.add(issueId);
        const evidenceCount = Array.isArray(issue.evidenceIds) ? issue.evidenceIds.length : 0;
        const priority = (issue.status === "open" ? 4 : 1) + (evidenceCount > 20 ? 3 : 0);
        scored.push({
          priority,
          tsMs: Number.isFinite(tsMs) ? tsMs : 0,
          sample: {
            sourceKind: "quality_workflow_issue",
            sourceId: issueId,
            createdAt: lastAt,
            signal: `status:${String(issue.status ?? "unknown")}|evidence:${evidenceCount}`,
            summary: {
              issueId: issue.issueId,
              status: issue.status,
              attribution: issue.attribution,
              evidenceCount,
              summary: redactHostPaths(String(issue.summary ?? "")).slice(0, 220),
            },
          },
        });
      }
    } catch {
      // Ignore unreadable ledger file
    }
  }

  for (const dir of archiveDirs) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const full = path.join(dir, entry.name);
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoffMs) continue;
        scored.push({
          priority: 5,
          tsMs: stat.mtimeMs,
          sample: {
            sourceKind: "handoff_large_archive",
            sourceId: entry.name,
            createdAt: new Date(stat.mtimeMs).toISOString(),
            signal: `archiveBytes:${stat.size}`,
            summary: { fileName: entry.name, bytes: stat.size },
          },
        });
      }
    } catch {
      // Ignore unreadable archive dir
    }
  }

  const seenAttachmentIds = new Set<string>();
  for (const root of attachmentRoots) {
    try {
      for (const sessionDir of fs.readdirSync(root, { withFileTypes: true })) {
        if (!sessionDir.isDirectory() || sessionDir.name === "handoff-archives") continue;
        const metaPath = path.join(root, sessionDir.name, "metadata.json");
        if (!fs.existsSync(metaPath)) continue;
        const stat = fs.statSync(metaPath);
        if (stat.mtimeMs < cutoffMs) continue;
        const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as {
          attachments?: Array<Record<string, unknown>>;
        };
        for (const att of parsed.attachments ?? []) {
          const attId = String(att.id ?? "");
          const utf8Bytes = Number(att.utf8Bytes ?? 0);
          if (!attId || seenAttachmentIds.has(attId) || utf8Bytes < 16_384) continue;
          const createdRaw = typeof att.createdAt === "string" ? att.createdAt : undefined;
          const tsMs = createdRaw ? Date.parse(createdRaw) : stat.mtimeMs;
          if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
          seenAttachmentIds.add(attId);
          usedAttachmentSource ??= root;
          const priority = utf8Bytes >= 65_536 ? 6 : 4;
          scored.push({
            priority,
            tsMs: Number.isFinite(tsMs) ? tsMs : stat.mtimeMs,
            sample: {
              sourceKind: "handoff_large_attachment",
              sourceId: attId,
              createdAt: createdRaw ?? new Date(stat.mtimeMs).toISOString(),
              signal: `purpose:${String(att.purpose ?? "unknown")}|utf8Bytes:${utf8Bytes}`,
              summary: {
                id: attId,
                sessionId: att.sessionId ?? sessionDir.name,
                purpose: att.purpose ?? "unknown",
                utf8Bytes,
                utf16Length: att.utf16Length ?? null,
              },
            },
          });
        }
      }
    } catch {
      // Ignore unreadable attachment metadata
    }
  }

  scored.sort((a, b) => b.priority - a.priority || b.tsMs - a.tsMs);
  return {
    sourcePath:
      archiveDirs[0] ??
      usedAttachmentSource ??
      ledgerFiles[0] ??
      path.join(os.homedir(), ".runweave", "quality-workflow"),
    samples: scored.slice(0, limit).map((item) => item.sample),
  };
}

function sampleSkillRoutingCatalog(
  repoRoot: string,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
  const skillsDir = path.join(repoRoot, "plugins", "toolkit", "skills");
  const samples: CuratedSample[] = [];
  if (fs.existsSync(skillsDir)) {
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    for (const skillName of entries) {
      const skillMd = path.join(skillsDir, skillName, "SKILL.md");
      if (!fs.existsSync(skillMd)) continue;
      const content = fs.readFileSync(skillMd, "utf8");
      const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const fmBytes = fmMatch ? Buffer.byteLength(fmMatch[0], "utf8") : 0;
      const bodyLines = content.split(/\r?\n/).length;
      samples.push({
        sourceKind: "toolkit_skill_catalog",
        sourceId: skillName,
        signal: `fmBytes=${fmBytes}|lines=${bodyLines}`,
        summary: {
          skillName,
          frontmatterBytes: fmBytes,
          totalLines: bodyLines,
          hasReferences: fs.existsSync(path.join(skillsDir, skillName, "references")) || fs.existsSync(path.join(skillsDir, skillName, "rules")),
          hasScripts: fs.existsSync(path.join(skillsDir, skillName, "scripts")),
        },
      });
    }
  }
  samples.sort((a, b) => Number(b.summary.frontmatterBytes ?? 0) - Number(a.summary.frontmatterBytes ?? 0));
  return { sourcePath: skillsDir, samples: samples.slice(0, limit) };
}

async function sampleRuntimeTriageApi(
  repoRoot: string,
  target: string,
  sinceDays: number,
  limit: number,
): Promise<{ sourcePath: string; samples: CuratedSample[] }> {
  const client = await resolveTargetBackend(target);
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const samples: CuratedSample[] = [];
  const seenRunIds = new Set<string>();
  let sourcePath = `${client.baseUrl}/api/runtime-status/triage`;
  try {
    const triage = await client.requestJson<{
      incidents?: Array<Record<string, unknown>>;
    }>("/api/runtime-status/triage");
    for (const inc of triage.incidents ?? []) {
      if (samples.length >= limit) break;
      const tsRaw = inc.updatedAt ?? inc.createdAt;
      const tsMs = typeof tsRaw === "string" ? Date.parse(tsRaw) : typeof tsRaw === "number" ? tsRaw : Number.NaN;
      if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
      samples.push({
        sourceKind: "runtime_triage_incident",
        sourceId: String(inc.id ?? inc.incidentId ?? "unknown"),
        createdAt: typeof tsRaw === "string" ? tsRaw : Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : undefined,
        signal: `status:${String(inc.status ?? inc.state ?? "unknown")}`,
        summary: inc,
      });
    }
  } catch {
    // fallback to scheduled-tasks runs
  }
  if (samples.length < limit) {
    try {
      const runs = await client.requestJson<{
        runs?: Array<Record<string, unknown>>;
      }>(`/api/scheduled-tasks/runs?source=quick-input&limit=${Math.max((limit - samples.length) * 3, 30)}`);
      for (const run of runs.runs ?? []) {
        if (samples.length >= limit) break;
        const runId = String(run.id ?? run.runId ?? "");
        if (!runId || seenRunIds.has(runId)) continue;
        const tsRaw = run.startedAt ?? run.createdAt ?? run.updatedAt;
        const tsMs = typeof tsRaw === "string" ? Date.parse(tsRaw) : typeof tsRaw === "number" ? tsRaw : Number.NaN;
        if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
        seenRunIds.add(runId);
        samples.push({
          sourceKind: "scheduled_task_run",
          sourceId: runId,
          createdAt: typeof tsRaw === "string" ? tsRaw : Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : undefined,
          signal: `outcome:${String(run.status ?? run.outcome ?? "unknown")}`,
          summary: {
            runId,
            taskId: run.taskId,
            status: run.status,
            outcome: run.outcome,
          },
        });
      }
    } catch {
      // ignore if unavailable
    }
  }
  if (samples.length < limit) {
    const dbPath = locateScheduledTasksDb();
    if (dbPath && fs.existsSync(dbPath)) {
      const db = openReadOnlySqlite(dbPath, repoRoot);
      try {
        const rows = db
          .prepare(
            `SELECT id, status, trigger_kind, payload_json
             FROM scheduled_runs
             ORDER BY rowid DESC
             LIMIT 200`,
          )
          .all() as Array<{ id: string; status: string; trigger_kind: string; payload_json: string }>;
        const scored: Array<{ priority: number; tsMs: number; sample: CuratedSample }> = [];
        for (const row of rows) {
          if (seenRunIds.has(row.id)) continue;
          let payload: Record<string, unknown> = {};
          try {
            payload = JSON.parse(row.payload_json) as Record<string, unknown>;
          } catch {
            // keep empty payload
          }
          const tsRaw = payload.finishedAt ?? payload.startedAt ?? payload.createdAt;
          const tsMs = typeof tsRaw === "string" ? Date.parse(tsRaw) : typeof tsRaw === "number" ? tsRaw : Number.NaN;
          if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
          const resultObj = (payload.result ?? null) as Record<string, unknown> | null;
          const outcome = String(resultObj?.outcome ?? payload.outcome ?? row.status ?? "unknown");
          const isFailure = row.status === "failed" || outcome === "failed" || outcome === "blocked";
          const priority = isFailure ? 5 : 1;
          scored.push({
            priority,
            tsMs: Number.isFinite(tsMs) ? tsMs : 0,
            sample: {
              sourceKind: "scheduled_task_run",
              sourceId: row.id,
              createdAt: typeof tsRaw === "string" ? tsRaw : Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : undefined,
              signal: `status:${row.status}|outcome:${outcome}|trigger:${row.trigger_kind}`,
              summary: {
                runId: row.id,
                taskId: payload.taskId ?? null,
                status: row.status,
                outcome,
                triggerKind: row.trigger_kind,
                summary: redactHostPaths(String(resultObj?.summary ?? payload.error ?? "")).slice(0, 220),
              },
            },
          });
        }
        scored.sort((a, b) => b.priority - a.priority || b.tsMs - a.tsMs);
        for (const item of scored) {
          if (samples.length >= limit) break;
          samples.push(item.sample);
        }
        if (samples.length > 0 && seenRunIds.size === 0) {
          sourcePath = dbPath;
        }
      } finally {
        db.close();
      }
    }
  }
  return { sourcePath, samples };
}

function sampleTrajectoryTracingState(
  repoRoot: string,
  sinceDays: number,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
  const cutoffIso = new Date(Date.now() - sinceDays * 24 * 60 * 60 * 1000).toISOString();
  const cutoffMs = Date.parse(cutoffIso);
  const scored: Array<{ priority: number; tsMs: number; sample: CuratedSample }> = [];
  const sourcesUsed: string[] = [];

  // 1. Read-only scan of activity.sqlite for heavy sessions, actor_agent='other', and missing result_status.
  const activityDbPath = locateActivitySqlite();
  if (activityDbPath && fs.existsSync(activityDbPath)) {
    sourcesUsed.push(activityDbPath);
    let db: SqliteDatabase | null = null;
    try {
      db = openReadOnlySqlite(activityDbPath, repoRoot);
      const rows = db
        .prepare(
          `SELECT
             terminal_session_id AS terminalSessionId,
             correlation_id AS correlationId,
             COUNT(*) AS factCount,
             SUM(CASE WHEN actor_agent = 'other' THEN 1 ELSE 0 END) AS otherAgentCount,
             SUM(CASE WHEN event_name = 'agent.tool.completed' AND result_status IS NULL THEN 1 ELSE 0 END) AS missingToolResultCount,
             SUM(CASE WHEN result_status = 'failed' THEN 1 ELSE 0 END) AS failedCount,
             MAX(occurred_at) AS latestAt
           FROM behavior_facts
           WHERE occurred_at >= ? AND terminal_session_id IS NOT NULL
           GROUP BY terminal_session_id
           ORDER BY factCount DESC
           LIMIT ?`,
        )
        .all(cutoffIso, Math.max(limit * 3, 40)) as Array<{
        terminalSessionId: string;
        correlationId: string | null;
        factCount: number;
        otherAgentCount: number;
        missingToolResultCount: number;
        failedCount: number;
        latestAt: string;
      }>;
      for (const row of rows) {
        const tsMs = Date.parse(row.latestAt) || 0;
        const isHeavy = row.factCount >= 200;
        const hasGap = row.otherAgentCount > 0 || row.missingToolResultCount > 0;
        const hasFailures = row.failedCount > 0;
        const priority =
          (isHeavy ? 8 : 0) +
          (hasFailures ? 6 : 0) +
          (hasGap ? 5 : 0) +
          (row.correlationId?.startsWith("traj_") ? 2 : 4);
        scored.push({
          priority,
          tsMs,
          sample: {
            sourceKind: "trajectory_activity_session",
            sourceId: row.terminalSessionId,
            createdAt: row.latestAt,
            signal: [
              `facts:${row.factCount}`,
              row.failedCount > 0 ? `failed:${row.failedCount}` : null,
              row.otherAgentCount > 0 ? `otherAgent:${row.otherAgentCount}` : null,
              row.missingToolResultCount > 0 ? `nullToolResult:${row.missingToolResultCount}` : null,
              row.correlationId?.startsWith("traj_") ? "has_traj_id" : "legacy_no_traj_id",
            ]
              .filter(Boolean)
              .join("|"),
            summary: {
              terminalSessionId: row.terminalSessionId,
              hasTrajectoryId: Boolean(row.correlationId?.startsWith("traj_")),
              factCount: row.factCount,
              failedCount: row.failedCount,
              otherAgentCount: row.otherAgentCount,
              missingToolResultCount: row.missingToolResultCount,
            },
          },
        });
      }
    } catch {
      // Read-only failure must never break curation.
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  // 2. Read-only scan of terminal-tasks & code-reviews for multi-subtask / multi-round review chains.
  const runweaveHome = path.join(os.homedir(), ".runweave", "browser-profile");
  const tasksBySource = new Map<string, { count: number; failed: number; latestAt: string }>();
  const reviewsBySource = new Map<string, { rounds: number; blocked: number; latestAt: string }>();
  if (fs.existsSync(runweaveHome)) {
    const profileDirs = fs.readdirSync(runweaveHome, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const dir of profileDirs) {
      const taskStatePath = path.join(runweaveHome, dir.name, "terminal-tasks", "state.json");
      if (fs.existsSync(taskStatePath)) {
        sourcesUsed.push(taskStatePath);
        try {
          const parsed = JSON.parse(fs.readFileSync(taskStatePath, "utf8")) as {
            tasks?: Array<{
              sourceTerminalSessionId?: string;
              updatedAt?: string;
              phase?: string;
              dispatches?: Array<{ sourceDelivery?: { receipt?: { outcome?: string } } }>;
            }>;
          };
          for (const task of parsed.tasks ?? []) {
            if (!task.sourceTerminalSessionId) continue;
            const ts = task.updatedAt ?? "";
            if (ts && Date.parse(ts) < cutoffMs) continue;
            const cur = tasksBySource.get(task.sourceTerminalSessionId) ?? { count: 0, failed: 0, latestAt: ts };
            cur.count += 1;
            const failed =
              task.phase === "unavailable" ||
              Boolean(task.dispatches?.some((d) => d.sourceDelivery?.receipt?.outcome && d.sourceDelivery.receipt.outcome !== "completed"));
            if (failed) cur.failed += 1;
            if (ts > cur.latestAt) cur.latestAt = ts;
            tasksBySource.set(task.sourceTerminalSessionId, cur);
          }
        } catch {
          // ignore
        }
      }
      const reviewStatePath = path.join(runweaveHome, dir.name, "terminal-code-reviews", "state.json");
      if (fs.existsSync(reviewStatePath)) {
        sourcesUsed.push(reviewStatePath);
        try {
          const parsed = JSON.parse(fs.readFileSync(reviewStatePath, "utf8")) as {
            records?: Array<{
              source?: { terminalId?: string };
              run?: { round?: number; phase?: string; updatedAt?: string };
            }>;
          };
          for (const rec of parsed.records ?? []) {
            const srcId = rec.source?.terminalId;
            if (!srcId) continue;
            const ts = rec.run?.updatedAt ?? "";
            if (ts && Date.parse(ts) < cutoffMs) continue;
            const cur = reviewsBySource.get(srcId) ?? { rounds: 0, blocked: 0, latestAt: ts };
            cur.rounds += 1;
            if (rec.run?.phase === "blocked" || rec.run?.phase === "failed") cur.blocked += 1;
            if (ts > cur.latestAt) cur.latestAt = ts;
            reviewsBySource.set(srcId, cur);
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const allMultiSources = new Set([...tasksBySource.keys(), ...reviewsBySource.keys()]);
  for (const srcTerminalId of allMultiSources) {
    const taskInfo = tasksBySource.get(srcTerminalId);
    const revInfo = reviewsBySource.get(srcTerminalId);
    const subtasks = taskInfo?.count ?? 0;
    const reviews = revInfo?.rounds ?? 0;
    if (subtasks + reviews < 2 && (revInfo?.blocked ?? 0) === 0) continue;
    const latestAt = [taskInfo?.latestAt ?? "", revInfo?.latestAt ?? ""].sort().at(-1) || undefined;
    const tsMs = latestAt ? Date.parse(latestAt) || 0 : 0;
    const priority = 10 + subtasks * 2 + reviews * 3 + (revInfo?.blocked ?? 0) * 4 + (taskInfo?.failed ?? 0) * 3;
    scored.push({
      priority,
      tsMs,
      sample: {
        sourceKind: "trajectory_cross_terminal_chain",
        sourceId: srcTerminalId,
        createdAt: latestAt,
        signal: `subtasks:${subtasks}|reviews:${reviews}|blockedReviews:${revInfo?.blocked ?? 0}|failedSubtasks:${taskInfo?.failed ?? 0}`,
        summary: {
          rootTerminalSessionId: srcTerminalId,
          subtaskCount: subtasks,
          failedSubtaskCount: taskInfo?.failed ?? 0,
          reviewRounds: reviews,
          blockedReviewRounds: revInfo?.blocked ?? 0,
        },
      },
    });
  }

  scored.sort((a, b) => b.priority - a.priority || b.tsMs - a.tsMs);
  return {
    sourcePath: sourcesUsed[0] ?? path.join(os.homedir(), ".runweave", "activity", "activity.sqlite"),
    samples: scored.slice(0, limit).map((item) => item.sample),
  };
}

function sanitizeHoldoutToken(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "sample";
}

function buildHoldoutInputAndCandidate(sample: CuratedSample): {
  inputSummary: string;
  candidateOutput: string;
  extraContext?: string;
} {
  if (sample.holdoutMaterial) {
    return sample.holdoutMaterial;
  }
  const s = sample.summary;
  const inputFields: Record<string, unknown> = {
    sourceKind: sample.sourceKind,
    sourceId: sample.sourceId,
    signal: sample.signal,
    ...(sample.createdAt ? { createdAt: sample.createdAt } : {}),
  };
  const candidateFields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (
      /^(outcome|verdict|decision|status|reason|rationale|guidance|nextAction|summary|response|output|reply|selected|matches|findings|error|blocker)/i.test(
        k,
      )
    ) {
      candidateFields[k] = v;
    } else {
      inputFields[k] = v;
    }
  }
  const inputSummary = JSON.stringify(inputFields, null, 2).slice(0, 4000);
  const candidateOutput = (
    Object.keys(candidateFields).length > 0 ? JSON.stringify(candidateFields, null, 2) : JSON.stringify(s, null, 2)
  ).slice(0, 4000);
  return { inputSummary, candidateOutput };
}

export function exportJudgeHoldoutTemplate(params: {
  suite: EvalSuiteName;
  samples: CuratedSample[];
  rubrics: RubricSpec[];
  exemplars: Exemplar[];
  dimension?: string;
  repoRoot?: string;
}): {
  holdoutTemplatePath: string;
  holdoutTemplateCount: number;
  holdoutTemplateUniqueSources: number;
  skippedExemplarOverlapCount: number;
} {
  const repoRoot = params.repoRoot ?? resolveRepoRoot();
  const targetRubrics = params.dimension
    ? params.rubrics.filter((r) => r.id === params.dimension)
    : params.rubrics;
  if (targetRubrics.length === 0) {
    throw new EvalValidationError(
      `Unknown --dimension "${params.dimension ?? ""}" for suite "${params.suite}" (valid: ${params.rubrics.map((r) => r.id).join(", ") || "none"}).`,
    );
  }

  const reservedGroups = new Set(params.exemplars.map((e) => e.sourceGroup));
  const reservedIds = new Set(params.exemplars.map((e) => e.id));
  const reservedContentKeys = new Set(
    params.exemplars.map((e) => buildJudgeSampleContentKey(e.inputSummary, e.candidateOutput)),
  );
  const usedIds = new Set<string>();
  const exportedSourceGroups = new Set<string>();
  let skippedExemplarOverlapCount = 0;

  const templateEntries: Array<Record<string, unknown>> = [];
  if (params.samples.length === 0) {
    let manualIdx = 1;
    let manualGroup = `holdout-${params.suite}-manual-${String(manualIdx).padStart(3, "0")}`;
    while (reservedGroups.has(manualGroup)) {
      manualIdx += 1;
      manualGroup = `holdout-${params.suite}-manual-${String(manualIdx).padStart(3, "0")}`;
    }
    exportedSourceGroups.add(manualGroup);
    for (const rubric of targetRubrics) {
      let id = `HOLDOUT-${params.suite.toUpperCase()}-MANUAL-${String(manualIdx).padStart(3, "0")}-${sanitizeHoldoutToken(rubric.id)}`;
      while (usedIds.has(id) || reservedIds.has(id)) {
        manualIdx += 1;
        id = `HOLDOUT-${params.suite.toUpperCase()}-MANUAL-${String(manualIdx).padStart(3, "0")}-${sanitizeHoldoutToken(rubric.id)}`;
      }
      usedIds.add(id);
      templateEntries.push({
        id,
        dimension: rubric.id,
        sourceGroup: manualGroup,
        inputSummary: "TODO: paste task goal / user query / context summary",
        candidateOutput: "TODO: paste candidate agent output to judge",
        humanScore: "TODO_1_TO_4",
        humanVerdict: "TODO_pass_or_fail_or_veto_fail",
        humanNote: "TODO: concise rationale explaining the human label (optional, ignored by calibrate-judge)",
      });
    }
  } else {
    for (let idx = 0; idx < params.samples.length; idx += 1) {
      const sample = params.samples[idx]!;
      const safeSrc = sanitizeHoldoutToken(sample.sourceId);
      const sourceGroup = `holdout-${params.suite}-${safeSrc}`;
      const { inputSummary, candidateOutput, extraContext } = buildHoldoutInputAndCandidate(sample);
      const contentKey = buildJudgeSampleContentKey(inputSummary, candidateOutput);

      // Never rename/suffix a sourceGroup or content that already exists in few-shot exemplars; skip to prevent leakage.
      if (reservedGroups.has(sourceGroup) || reservedContentKeys.has(contentKey)) {
        skippedExemplarOverlapCount += 1;
        continue;
      }

      const candidateRows: Array<Record<string, unknown>> = [];
      let idOverlapWithExemplar = false;
      for (const rubric of targetRubrics) {
        const baseId = `HOLDOUT-${safeSrc}-${sanitizeHoldoutToken(rubric.id)}`;
        if (reservedIds.has(baseId)) {
          idOverlapWithExemplar = true;
          break;
        }
        let id = baseId;
        let dup = 2;
        while (usedIds.has(id)) {
          id = `${baseId}-${dup}`;
          dup += 1;
        }
        candidateRows.push({
          id,
          dimension: rubric.id,
          sourceGroup,
          signal: sample.signal,
          sourceRef: `${sample.sourceKind}:${sample.sourceId}`,
          inputSummary,
          candidateOutput,
          ...(extraContext ? { extraContext } : {}),
          humanScore: "TODO_1_TO_4",
          humanVerdict: "TODO_pass_or_fail_or_veto_fail",
          humanNote: "",
        });
      }
      if (idOverlapWithExemplar) {
        skippedExemplarOverlapCount += 1;
        continue;
      }
      for (const row of candidateRows) {
        usedIds.add(String(row.id));
        templateEntries.push(row);
      }
      exportedSourceGroups.add(sourceGroup);
    }
  }

  const curationDir = path.join(getEvalHomeDir(), "curation");
  ensurePrivateDir(curationDir);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const holdoutTemplatePath = path.join(curationDir, `${stamp}-${params.suite}-holdout-template.yaml`);
  const defaultHoldoutPath = getUserJudgeHoldoutPath(params.suite);
  const rubricGuideLines = targetRubrics.flatMap((r) => [
    `#   - ${r.id} (${r.title}, passThreshold=${r.passThreshold ?? 3}, vetoOnScore1=${r.vetoOnScore1 !== false}):`,
    ...r.levels.map((l) => `#       ${l.score} (${l.label}): ${l.description}`),
  ]);
  const header = [
    `# Independent Judge Calibration Holdout Template (suite: ${params.suite})`,
    `# Unique sources exported: ${exportedSourceGroups.size} | Total dimension rows: ${templateEntries.length} | Skipped exemplar overlaps: ${skippedExemplarOverlapCount}`,
    `#`,
    `# Workflow:`,
    `#   1. Review each sample below and replace humanScore (1|2|3|4) and humanVerdict (pass|fail|veto_fail).`,
    `#      Entries left with TODO_* placeholders are intentionally rejected by calibrate-judge (exit 2).`,
    `#   2. Remove unwanted entries, keep sourceGroup/content disjoint from exemplars.yaml (anti-leakage enforced),`,
    `#      and save/merge to: ${defaultHoldoutPath}`,
    `#   3. Run: rw eval calibrate-judge --suite ${params.suite} --judge-provider agy --holdout "${defaultHoldoutPath}"`,
    `#      (Tier 2 gate requires >=30 distinct independent sourceGroup samples; multi-dimension rows from the same source count once.)`,
    `#`,
    `# Rubrics in this template:`,
    ...rubricGuideLines,
    ``,
  ].join("\n");

  const yamlBody = stringifyYaml(
    {
      schemaVersion: 1,
      suite: params.suite,
      generatedAt: new Date().toISOString(),
      samples: templateEntries,
    },
    repoRoot,
  );
  atomicWritePrivateFile(holdoutTemplatePath, `${header}${yamlBody}`, { repoRoot });
  return {
    holdoutTemplatePath,
    holdoutTemplateCount: templateEntries.length,
    holdoutTemplateUniqueSources: exportedSourceGroups.size,
    skippedExemplarOverlapCount,
  };
}

export async function runCurate(options: CurateOptions): Promise<CurateResult> {
  const repoRoot = resolveRepoRoot();
  let sampled: {
    sourcePath: string;
    samples: CuratedSample[];
    supervisionAudit?: SupervisionAuditSummary;
    scheduledTasksAudit?: ScheduledTasksAuditSummary | null;
    snapshotExportDir?: string;
  };

  if (options.suite === "task-supervision") {
    sampled = sampleSupervisionSqlite(
      repoRoot,
      options.sinceDays,
      options.limit,
      Boolean(options.exportSnapshots),
    );
  } else if (options.suite === "experience-memory") {
    sampled = sampleExperienceSqlite(repoRoot, options.sinceDays, options.limit);
  } else if (options.suite === "code-review-loop") {
    sampled = sampleCodeReviewState(options.sinceDays, options.limit);
  } else if (options.suite === "skill-routing") {
    sampled = sampleSkillRoutingCatalog(repoRoot, options.limit);
  } else if (options.suite === "subtask-orchestration") {
    sampled = sampleTerminalTasksState(options.sinceDays, options.limit);
  } else if (options.suite === "handoff-continuity") {
    sampled = sampleQualityAndHandoffState(options.sinceDays, options.limit);
  } else if (options.suite === "trajectory-tracing") {
    sampled = sampleTrajectoryTracingState(repoRoot, options.sinceDays, options.limit);
  } else if (options.suite === "agent-role-prompts") {
    sampled = {
      sourcePath: path.join(repoRoot, "evals", "suites", "agent-role-prompts", "cases", "live-scenarios.yaml"),
      samples: [],
    };
  } else {
    sampled = await sampleRuntimeTriageApi(
      repoRoot,
      options.target ?? "stable",
      options.sinceDays,
      options.limit,
    );
  }

  const result: CurateResult = {
    suite: options.suite,
    readOnlyVerified: true,
    sourcePath: sampled.sourcePath,
    sinceDays: options.sinceDays,
    sampledCount: sampled.samples.length,
    samples: sampled.samples,
    ...(sampled.supervisionAudit ? { supervisionAudit: sampled.supervisionAudit } : {}),
    ...(sampled.scheduledTasksAudit !== undefined
      ? { scheduledTasksAudit: sampled.scheduledTasksAudit }
      : {}),
    ...(sampled.snapshotExportDir ? { snapshotExportDir: sampled.snapshotExportDir } : {}),
  };

  if (options.expandVariants > 0 && sampled.samples.length > 0) {
    const existingGoldIds = new Set(
      loadMergedCases(repoRoot, options.suite)
        .filter((c) => c.gold)
        .map((c) => c.id),
    );
    const prompt = [
      `You are curating AI Harness Evaluation cases for Runweave suite "${options.suite}".`,
      "Perform Open/Axial Coding on the production failure/boundary samples below, cluster root causes, and propose",
      `up to ${options.expandVariants} Bloom-style boundary variant draft cases (split="calibration", origin="bloom_variant", gold=false).`,
      `Never reuse existing gold case IDs: ${Array.from(existingGoldIds).join(", ") || "(none)"}.`,
      "",
      "Samples:",
      JSON.stringify(sampled.samples.slice(0, 12), null, 2),
      "",
      'Return ONLY JSON: {"clusters": [{"name": "...", "count": 1, "description": "..."}], "draftCases": [{"id": "...", "group": "...", "rationale": "...", "difficulty": "L2", "capabilityTags": ["..."], "input": {"userPrompt": "..."}}]}',
    ].join("\n");

    const llmRes = await invokeModelCli({
      provider: options.provider ?? "agy",
      model: options.model,
      prompt,
      timeoutMs: 180_000,
    });

    let parsed: {
      clusters?: Array<{ name: string; count: number; description: string }>;
      draftCases?: Array<Record<string, unknown>>;
    } = {};
    try {
      const fenced = llmRes.text.match(/```(?:json)?\s*([\s\S]*?)```/i);
      const raw = fenced?.[1]?.trim() ?? llmRes.text.trim();
      const s = raw.indexOf("{");
      const e = raw.lastIndexOf("}");
      parsed = JSON.parse(s >= 0 && e > s ? raw.slice(s, e + 1) : raw) as typeof parsed;
    } catch {
      parsed = { clusters: [], draftCases: [] };
    }

    const drafts = (parsed.draftCases ?? []).filter(
      (d) => typeof d.id === "string" && !existingGoldIds.has(d.id),
    );
    const curationDir = path.join(getEvalHomeDir(), "curation");
    ensurePrivateDir(curationDir);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const draftFilePath = path.join(curationDir, `${stamp}-${options.suite}-drafts.yaml`);
    atomicWritePrivateFile(
      draftFilePath,
      stringifyYaml(
        {
          suite: options.suite,
          generatedAt: new Date().toISOString(),
          sourcePath: sampled.sourcePath,
          clusters: parsed.clusters ?? [],
          draftCases: drafts,
        },
        repoRoot,
      ),
      { repoRoot },
    );

    result.clusters = parsed.clusters ?? [];
    result.draftVariantsCount = drafts.length;
    result.draftFilePath = draftFilePath;
  }

  if (options.exportHoldoutTemplate) {
    const { rubrics, exemplars } = loadMergedExemplarsAndRubrics(repoRoot, options.suite);
    const exported = exportJudgeHoldoutTemplate({
      suite: options.suite,
      samples: sampled.samples,
      rubrics,
      exemplars,
      dimension: options.dimension,
      repoRoot,
    });
    result.holdoutTemplatePath = exported.holdoutTemplatePath;
    result.holdoutTemplateCount = exported.holdoutTemplateCount;
    result.holdoutTemplateUniqueSources = exported.holdoutTemplateUniqueSources;
    result.skippedExemplarOverlapCount = exported.skippedExemplarOverlapCount;
  }

  return result;
}

function parseArgs(argv: string[]): CurateOptions {
  let suiteRaw = "";
  let fromLogs = true;
  let sinceDays = 14;
  let limit = 20;
  let expandVariants = 0;
  let exportSnapshots = false;
  let exportHoldoutTemplate = false;
  let dimension: string | undefined;
  let verifySnapshots = false;
  let curateTrajectorySnapshotsFlag = false;
  let activityDbPath: string | undefined;
  let rawHookSourcePath: string | undefined;
  let provider: ModelCliProvider | undefined;
  let model: string | undefined;
  let target = "stable";
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") continue;
    if (arg === "--suite") suiteRaw = argv[++i] ?? "";
    else if (arg === "--from-logs") fromLogs = true;
    else if (arg === "--since-days") sinceDays = Number(argv[++i] ?? "14");
    else if (arg === "--limit") limit = Number(argv[++i] ?? "20");
    else if (arg === "--expand-variants") expandVariants = Number(argv[++i] ?? "0");
    else if (arg === "--export-snapshots") exportSnapshots = true;
    else if (arg === "--export-holdout-template") exportHoldoutTemplate = true;
    else if (arg === "--dimension") dimension = argv[++i];
    else if (arg === "--verify-snapshots") verifySnapshots = true;
    else if (arg === "--curate-trajectory-snapshots") curateTrajectorySnapshotsFlag = true;
    else if (arg === "--activity-db") activityDbPath = argv[++i];
    else if (arg === "--raw-hook-source") rawHookSourcePath = argv[++i];
    else if (arg === "--provider") provider = argv[++i] as ModelCliProvider;
    else if (arg === "--model") model = argv[++i];
    else if (arg === "--target") target = argv[++i] ?? "stable";
    else if (arg === "--json") json = true;
  }

  if (!isEvalSuiteName(suiteRaw)) {
    throw new EvalValidationError(
      `--suite must be one of: task-supervision, experience-memory, runtime-status-triage, skill-routing, code-review-loop, handoff-continuity, subtask-orchestration, trajectory-tracing, agent-role-prompts (got "${suiteRaw}")`,
    );
  }
  return {
    suite: suiteRaw,
    fromLogs,
    sinceDays: Number.isFinite(sinceDays) && sinceDays > 0 ? sinceDays : 14,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 20,
    expandVariants:
      Number.isFinite(expandVariants) && expandVariants >= 0 ? expandVariants : 0,
    exportSnapshots,
    exportHoldoutTemplate,
    dimension,
    verifySnapshots,
    curateTrajectorySnapshots: curateTrajectorySnapshotsFlag,
    activityDbPath,
    rawHookSourcePath,
    provider,
    model,
    target,
    json,
  };
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  process.env.PROMPTFOO_DISABLE_TELEMETRY = "1";
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.curateTrajectorySnapshots) {
      const repoRoot = resolveRepoRoot();
      const created = curateTrajectorySnapshots({
        repoRoot,
        activityDbPath: opts.activityDbPath,
        rawHookSourcePath: opts.rawHookSourcePath,
      });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(created, null, 2)}\n`);
      } else {
        console.log(`[curate] curated ${created.manifest.snapshots.length} trajectory snapshots -> ${created.manifestPath}`);
      }
      process.exit(EVAL_EXIT_CODES.OK);
    }
    if (opts.verifySnapshots) {
      const repoRoot = resolveRepoRoot();
      const verified = verifyTrajectorySnapshots({ repoRoot, activityDbPath: opts.activityDbPath });
      if (opts.json) {
        process.stdout.write(`${JSON.stringify(verified, null, 2)}\n`);
      } else {
        console.log(`[curate] verify-snapshots ok=${verified.ok} checked=${verified.checked}${verified.errors.length ? ` errors=${verified.errors.join("; ")}` : ""}`);
      }
      process.exit(verified.ok ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.VALIDATION_OR_LEAKAGE_ERROR);
    }
    const res = await runCurate(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      console.log(
        `[curate] suite=${res.suite} readOnly=true source=${res.sourcePath} sampled=${res.sampledCount}`,
      );
      for (const s of res.samples.slice(0, 10)) {
        console.log(
          `  - ${s.sourceKind} ${s.sourceId} (${s.createdAt ?? "n/a"}) [${s.signal}]`,
        );
      }
      if (res.draftFilePath) {
        console.log(
          `[curate] wrote ${res.draftVariantsCount ?? 0} draft variant(s) to ${res.draftFilePath}`,
        );
      }
      if (res.holdoutTemplatePath) {
        console.log(
          `[curate] wrote ${res.holdoutTemplateCount ?? 0} judge holdout annotation template entry(ies) to ${res.holdoutTemplatePath}`,
        );
      }
    }
    process.exit(EVAL_EXIT_CODES.OK);
  } catch (error) {
    const exitCode =
      error instanceof EvalValidationError
        ? error.exitCode
        : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(exitCode);
  }
}
