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
import type { ModelCliProvider } from "../core/judge.ts";
import type { EvalSuiteName } from "../core/types.ts";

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
  ensurePrivateDir,
  EvalValidationError,
  getEvalHomeDir,
  isEvalSuiteName,
  loadMergedCases,
  resolveRepoRoot,
  stringifyYaml,
} = unwrapNs(manifestNs);
const { EVAL_EXIT_CODES } = unwrapNs(typesNs);

export interface CurateOptions {
  suite: EvalSuiteName;
  fromLogs: boolean;
  sinceDays: number;
  limit: number;
  expandVariants: number;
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
}

export interface CurateResult {
  suite: EvalSuiteName;
  readOnlyVerified: true;
  sourcePath: string;
  sinceDays: number;
  sampledCount: number;
  samples: CuratedSample[];
  clusters?: Array<{ name: string; count: number; description: string }>;
  draftVariantsCount?: number;
  draftFilePath?: string;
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

function sampleSupervisionSqlite(
  repoRoot: string,
  sinceDays: number,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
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
    const rows = db
      .prepare(
        `SELECT seq, id, watch_id, thread_id, reply_id, turn_id, summary
         FROM decisions
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(Math.max(limit * 10, 200)) as Array<{
      seq: number;
      id: string;
      watch_id: string;
      thread_id: string;
      reply_id: string;
      turn_id: string;
      summary: string;
    }>;

    const scored: Array<{ priority: number; sample: CuratedSample }> = [];
    for (const row of rows) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(row.summary) as Record<string, unknown>;
      } catch {
        continue;
      }
      const createdAt =
        typeof parsed.createdAt === "string" ? parsed.createdAt : undefined;
      if (createdAt && createdAt < cutoffIso) continue;

      const outcome = String(parsed.outcome ?? "unknown");
      const delivery = String(parsed.delivery ?? "unknown");
      const durationMs = Number(parsed.durationMs ?? 0);
      const deliveryBlock = parsed.deliveryBlock
        ? String(parsed.deliveryBlock)
        : undefined;

      let priority = 1;
      const signals: string[] = [];
      if (deliveryBlock) {
        priority += 5;
        signals.push(`deliveryBlock:${deliveryBlock}`);
      }
      if (delivery === "unknown" || delivery === "offered") {
        priority += 4;
        signals.push(`delivery:${delivery}`);
      }
      if (outcome === "blocked") {
        priority += 3;
        signals.push("outcome:blocked");
      }
      if (outcome === "continue") {
        priority += 2;
        signals.push("outcome:continue");
      }
      if (durationMs >= 45_000) {
        priority += 2;
        signals.push(`slow:${Math.round(durationMs / 1000)}s`);
      }

      scored.push({
        priority,
        sample: {
          sourceKind: "supervision_decision",
          sourceId: row.id,
          createdAt,
          signal: signals.join(",") || `outcome:${outcome}`,
          summary: {
            seq: row.seq,
            decisionId: row.id,
            watchId: row.watch_id,
            threadId: row.thread_id,
            outcome,
            delivery,
            deliveryBlock,
            durationMs,
            model: parsed.model,
            reason:
              typeof parsed.reason === "string"
                ? parsed.reason.slice(0, 280)
                : undefined,
            scores: parsed.scores,
          },
        },
      });
    }

    scored.sort((a, b) => b.priority - a.priority);
    return {
      sourcePath: dbPath,
      samples: scored.slice(0, limit).map((s) => s.sample),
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

function sampleQualityAndHandoffState(
  sinceDays: number,
  limit: number,
): { sourcePath: string; samples: CuratedSample[] } {
  const ledgerFiles = locateBrowserProfileFiles(path.join("quality-workflow", "ledger.json"));
  const archiveDirs = locateBrowserProfileFiles(path.join("terminal-text-attachments", "handoff-archives"));
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const scored: Array<{ priority: number; tsMs: number; sample: CuratedSample }> = [];

  for (const ledgerFile of ledgerFiles) {
    try {
      const parsed = JSON.parse(fs.readFileSync(ledgerFile, "utf8")) as { issues?: Array<Record<string, unknown>> };
      for (const issue of parsed.issues ?? []) {
        const lastAt = typeof issue.lastAt === "string" ? issue.lastAt : undefined;
        const tsMs = lastAt ? Date.parse(lastAt) : Number.NaN;
        if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
        const evidenceCount = Array.isArray(issue.evidenceIds) ? issue.evidenceIds.length : 0;
        const priority = (issue.status === "open" ? 4 : 1) + (evidenceCount > 20 ? 3 : 0);
        scored.push({
          priority,
          tsMs: Number.isFinite(tsMs) ? tsMs : 0,
          sample: {
            sourceKind: "quality_workflow_issue",
            sourceId: String(issue.issueId ?? "unknown"),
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

  scored.sort((a, b) => b.priority - a.priority || b.tsMs - a.tsMs);
  return {
    sourcePath: ledgerFiles[0] ?? archiveDirs[0] ?? path.join(os.homedir(), ".runweave", "browser-profile", "*", "quality-workflow", "ledger.json"),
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
  target: string,
  sinceDays: number,
  limit: number,
): Promise<{ sourcePath: string; samples: CuratedSample[] }> {
  const client = await resolveTargetBackend(target);
  const cutoffMs = Date.now() - sinceDays * 24 * 60 * 60 * 1000;
  const samples: CuratedSample[] = [];
  try {
    const triage = await client.requestJson<{
      incidents?: Array<Record<string, unknown>>;
    }>("/api/runtime-status/triage");
    for (const inc of triage.incidents ?? []) {
      if (samples.length >= limit) break;
      const tsRaw = inc.updatedAt ?? inc.createdAt;
      const tsMs = typeof tsRaw === "string" ? Date.parse(tsRaw) : Number.NaN;
      if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
      samples.push({
        sourceKind: "runtime_triage_incident",
        sourceId: String(inc.id ?? inc.incidentId ?? "unknown"),
        createdAt: typeof tsRaw === "string" ? tsRaw : undefined,
        signal: `status:${String(inc.status ?? "unknown")}`,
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
      }>(`/api/scheduled-tasks/runs?limit=${Math.max((limit - samples.length) * 3, 30)}`);
      for (const run of runs.runs ?? []) {
        if (samples.length >= limit) break;
        const tsRaw = run.startedAt ?? run.createdAt ?? run.updatedAt;
        const tsMs = typeof tsRaw === "string" ? Date.parse(tsRaw) : Number.NaN;
        if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
        samples.push({
          sourceKind: "scheduled_task_run",
          sourceId: String(run.id ?? run.runId ?? "unknown"),
          createdAt: typeof tsRaw === "string" ? tsRaw : undefined,
          signal: `outcome:${String(run.status ?? run.outcome ?? "unknown")}`,
          summary: {
            runId: run.id ?? run.runId,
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
  return { sourcePath: `${client.baseUrl}/api/runtime-status/triage`, samples };
}

export async function runCurate(options: CurateOptions): Promise<CurateResult> {
  const repoRoot = resolveRepoRoot();
  let sampled: { sourcePath: string; samples: CuratedSample[] };

  if (options.suite === "task-supervision") {
    sampled = sampleSupervisionSqlite(repoRoot, options.sinceDays, options.limit);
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
  } else {
    sampled = await sampleRuntimeTriageApi(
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

  return result;
}

function parseArgs(argv: string[]): CurateOptions {
  let suiteRaw = "";
  let fromLogs = true;
  let sinceDays = 14;
  let limit = 20;
  let expandVariants = 0;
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
    else if (arg === "--provider") provider = argv[++i] as ModelCliProvider;
    else if (arg === "--model") model = argv[++i];
    else if (arg === "--target") target = argv[++i] ?? "stable";
    else if (arg === "--json") json = true;
  }

  if (!isEvalSuiteName(suiteRaw)) {
    throw new EvalValidationError(
      `--suite must be one of: task-supervision, experience-memory, runtime-status-triage (got "${suiteRaw}")`,
    );
  }
  return {
    suite: suiteRaw,
    fromLogs,
    sinceDays: Number.isFinite(sinceDays) && sinceDays > 0 ? sinceDays : 14,
    limit: Number.isFinite(limit) && limit > 0 ? limit : 20,
    expandVariants:
      Number.isFinite(expandVariants) && expandVariants >= 0 ? expandVariants : 0,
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
