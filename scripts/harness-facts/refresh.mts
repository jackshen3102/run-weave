import { createRequire } from "node:module";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, open, utimes } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { deriveCodeReviewBlockKind, type CodeReviewRun } from "../../packages/shared/src/terminal/code-review.ts";
import {
  failureHistoryDirectory,
  historyFilename,
  supervisionFailures,
  type SupervisionFailure,
} from "../../backend/src/task-supervision/failure-history.ts";
import { resolveScheduledTaskStoragePaths, resolveStoragePaths } from "../../backend/src/utils/path.ts";
import { harnessReviewUrl } from "../../backend/src/daily-overview/harness-facts-reader.ts";
import { incidentSummary } from "../harness-evolution/incidents.mts";
import { collectEvalFacts, entries } from "./eval-sources.mts";

// Use the same native SQLite dependency as the source stores.
const require = createRequire(new URL("../../backend/package.json", import.meta.url));
const Database = require("better-sqlite3");
type Put = (source: string, id: string, body: object, signature?: string) => void;

function readOnly(file: string) {
  try {
    statSync(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  return new Database(file, { readonly: true, fileMustExist: true });
}

function collectScheduled(file: string, put: Put) {
  const db = readOnly(file);
  if (!db) return;
  try {
    for (const row of db
      .prepare(
        `SELECT id, task_id taskId, scheduled_for scheduledFor, status,
      json_extract(payload_json,'$.outcome') outcome, json_extract(payload_json,'$.startedAt') startedAt,
      json_extract(payload_json,'$.finishedAt') finishedAt, json_extract(payload_json,'$.error.code') errorCode,
      json_extract(payload_json,'$.dispatch.latenessMs') latenessMs FROM scheduled_runs`,
      )
      .iterate()) {
      if (row.errorCode && !/^[\w.-]{1,96}$/.test(row.errorCode)) row.errorCode = "unknown";
      put("scheduled", row.id, row);
    }
  } finally {
    db.close();
  }
}

async function collectSupervision(dir: string, put: Put) {
  const db = readOnly(path.join(dir, "supervision.sqlite"));
  const active = new Set<string>();
  function record(f: SupervisionFailure) {
    const { watchId, decisionId, at, code, durationMs } = f;
    put("supervision", JSON.stringify([watchId, decisionId]), { watchId, decisionId, at, code, durationMs });
  }
  try {
    if (db) {
      // Take the live snapshot first. Each removed watch has a published archive before it disappears.
      db.exec("BEGIN");
      for (const { id } of db.prepare("SELECT id FROM watches").all()) {
        active.add(historyFilename(id));
        const failed = new Set<string>();
        for await (const f of supervisionFailures(db, id)) {
          record(f);
          if (f.decisionId) failed.add(f.decisionId);
        }
        for (const d of db
          .prepare(
            `SELECT id,json_extract(summary,'$.createdAt') at FROM decisions WHERE watch_id=? AND json_extract(summary,'$.outcome')='completed'`,
          )
          .iterate(id)) {
          if (!failed.has(d.id))
            put("supervision_success", JSON.stringify([id, d.id]), {
              watchId: id,
              decisionId: d.id,
              at: d.at,
            });
        }
      }
      db.exec("COMMIT");
    }
    const archives = path.join(dir, failureHistoryDirectory);
    for (const file of await entries(archives)) {
      if (!file.isFile() || !file.name.endsWith(".jsonl") || active.has(file.name)) continue;
      const stream = createReadStream(path.join(archives, file.name));
      try {
        for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
          record(JSON.parse(line));
        }
      } finally {
        stream.destroy();
      }
    }
  } finally {
    db?.close();
  }
}

function collectCodeReviews(file: string, put: Put) {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  let ledger: { schemaVersion?: unknown; records?: unknown };
  try {
    ledger = JSON.parse(raw) as { schemaVersion?: unknown; records?: unknown };
  } catch {
    return;
  }
  if (ledger?.schemaVersion !== 1 || !Array.isArray(ledger.records)) return;
  for (const record of ledger.records) {
    const run = (record as { run?: CodeReviewRun } | null)?.run;
    if (!run || typeof run.reviewId !== "string" || !run.reviewId) continue;
    const blockKind = run.blockKind ?? deriveCodeReviewBlockKind(run) ?? null;
    const errorCode =
      run.error?.code && /^[\w.-]{1,96}$/.test(run.error.code)
        ? run.error.code
        : run.error?.code
          ? "unknown"
          : null;
    put("code_review", run.reviewId, {
      reviewId: run.reviewId,
      caseId: run.caseId ?? run.reviewId,
      kind: run.kind ?? "code",
      phase: run.phase,
      caseStatus: run.caseStatus ?? "open",
      round: typeof run.round === "number" ? run.round : 1,
      reviewerProvider: run.reviewerProvider ?? "codex",
      errorCode,
      blockKind,
      stale: Boolean(run.stale),
      findingCount: typeof run.findingCount === "number" ? run.findingCount : null,
      createdAt: run.createdAt ?? null,
      updatedAt: run.updatedAt ?? run.createdAt ?? null,
    });
  }
}

function safeCode(value: unknown, maxLen = 96): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (/gh[pousr]_|github_pat_|glpat-|sk-|\/Users\/|\/home\/|~\/\.runweave/i.test(trimmed)) return null;
  return /^[\w.:/-]+$/.test(trimmed) ? trimmed : null;
}

function safeRevision(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[a-zA-Z0-9._-]{4,80}$/.test(trimmed) ? trimmed : null;
}

function collectEvolutionLedger(file: string, put: Put) {
  const db = readOnly(file);
  if (!db) return;
  try {
    if (db.pragma("user_version", { simple: true }) !== 1) return;
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const issueCountsByStatus: Record<string, number> = {};
    let latestUpdatedAt: string | null = null;
    const bumpUpdated = (value: unknown) => {
      if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
        const iso = new Date(Date.parse(value)).toISOString();
        if (!latestUpdatedAt || iso > latestUpdatedAt) latestUpdatedAt = iso;
      }
    };

    if (tables.has("issues")) {
      for (const row of db
        .prepare(
          `SELECT fingerprint, suite, failure_class, status, priority_score, occurrences,
                  attempt_count, pr_retry_count, block_reason, pr_number, pr_url,
                  merge_commit_sha, deployment_id, deployed_revision, cooldown_until, updated_at
           FROM issues`,
        )
        .iterate() as Iterable<Record<string, unknown>>) {
        const status = String(row.status ?? "detected");
        issueCountsByStatus[status] = (issueCountsByStatus[status] ?? 0) + 1;
        bumpUpdated(row.updated_at);
        put("evolution_issue", String(row.fingerprint), {
          fingerprint: String(row.fingerprint).slice(0, 64),
          suite: safeCode(row.suite) ?? "unknown",
          failureClass: safeCode(row.failure_class) ?? "unknown",
          status,
          priorityScore: Number(row.priority_score ?? 0),
          occurrences: Number(row.occurrences ?? 0),
          attemptCount: Number(row.attempt_count ?? 0),
          prRetryCount: Number(row.pr_retry_count ?? 0),
          blockReason: safeCode(row.block_reason, 120),
          prNumber: typeof row.pr_number === "number" ? row.pr_number : null,
          prUrl: harnessReviewUrl(row.pr_url),
          mergeCommitSha: safeRevision(row.merge_commit_sha),
          deploymentId: safeCode(row.deployment_id),
          deployedRevision: safeRevision(row.deployed_revision),
          cooldownUntil: typeof row.cooldown_until === "string" ? row.cooldown_until : null,
          updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
        });
      }
    }

    let latestDeployment: Record<string, unknown> | null = null;
    if (tables.has("deployments")) {
      for (const row of db
        .prepare(
          `SELECT id, target_commit_sha, update_mode, status, health_revision,
                  rollback_reason, revert_pr_url, started_at, finished_at
           FROM deployments ORDER BY started_at DESC LIMIT 100`,
        )
        .iterate() as Iterable<Record<string, unknown>>) {
        const fact = {
          id: safeCode(row.id) ?? String(row.id).slice(0, 64),
          targetCommitSha: safeRevision(row.target_commit_sha),
          updateMode: safeCode(row.update_mode) ?? "auto",
          status: safeCode(row.status) ?? "unknown",
          healthRevision: safeRevision(row.health_revision),
          rollbackReason: safeCode(row.rollback_reason, 120),
          revertPrUrl: harnessReviewUrl(row.revert_pr_url),
          startedAt: typeof row.started_at === "string" ? row.started_at : null,
          finishedAt: typeof row.finished_at === "string" ? row.finished_at : null,
        };
        if (!latestDeployment) latestDeployment = fact;
        bumpUpdated(row.finished_at ?? row.started_at);
        put("evolution_deployment", fact.id, fact);
      }
    }

    let activeLivingCases = 0;
    let archivedLivingCases = 0;
    const coveredSuites = new Set<string>();
    if (tables.has("living_cases")) {
      for (const row of db
        .prepare("SELECT suite, lifecycle, COUNT(*) AS count, MAX(updated_at) AS max_updated FROM living_cases GROUP BY suite, lifecycle")
        .all() as Array<{ suite: string; lifecycle: string; count: number; max_updated: string | null }>) {
        bumpUpdated(row.max_updated);
        if (row.lifecycle === "active") {
          activeLivingCases += Number(row.count ?? 0);
          const suite = safeCode(row.suite);
          if (suite) coveredSuites.add(suite);
        } else {
          archivedLivingCases += Number(row.count ?? 0);
        }
      }
    }

    let frozenBadCommit: string | null = null;
    let freezeReason: string | null = null;
    let freezeRevertPrUrl: string | null = null;
    if (tables.has("deploy_control")) {
      const ctrl = db
        .prepare("SELECT frozen_bad_commit, freeze_reason, revert_pr_url, updated_at FROM deploy_control WHERE id = 1")
        .get() as Record<string, unknown> | undefined;
      if (ctrl) {
        frozenBadCommit = safeRevision(ctrl.frozen_bad_commit);
        freezeReason = safeCode(ctrl.freeze_reason, 120);
        freezeRevertPrUrl = harnessReviewUrl(ctrl.revert_pr_url);
        bumpUpdated(ctrl.updated_at);
      }
    }

    put("evolution_summary", "latest", {
      activeLivingCases,
      archivedLivingCases,
      coveredSuites: [...coveredSuites].sort(),
      issueCountsByStatus,
      cooledDownCount: issueCountsByStatus.cooled_down ?? 0,
      frozenBadCommit,
      freezeReason,
      freezeRevertPrUrl,
      latestDeploymentId: latestDeployment?.id ?? null,
      latestDeploymentStatus: latestDeployment?.status ?? null,
      latestDeploymentRevision:
        latestDeployment?.healthRevision ?? latestDeployment?.targetCommitSha ?? null,
      updatedAt: latestUpdatedAt,
    });
  } finally {
    db.close();
  }
}

export async function refreshHarnessFacts(options: {
  stateRoot: string;
  scheduledDb: string;
  supervisionDir: string;
  incidentsDb?: string;
  codeReviewsState?: string;
  evolutionLedgerDb?: string;
}) {
  const dir = path.join(options.stateRoot, "harness-facts");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const file = path.join(dir, "index.sqlite");
  const handle = await open(file, "a", 0o600);
  try {
    await handle.chmod(0o600);
  } finally {
    await handle.close();
  }
  const db = new Database(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    const version = db.pragma("user_version", { simple: true });
    if (version !== 0 && version !== 1)
      throw new Error(`Unsupported harness-facts schemaVersion: ${version}`);
    if (version === 0) {
      if (db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get())
        throw new Error("Expected an empty database for harness-facts initialization");
      db.exec(`CREATE TABLE facts(source TEXT NOT NULL, id TEXT NOT NULL,
        body TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(source,id)) WITHOUT ROWID;
        PRAGMA user_version=1`);
    }
    db.exec("CREATE TEMP TABLE seen(source TEXT, id TEXT, PRIMARY KEY(source,id)) WITHOUT ROWID");
    const seen = db.prepare("INSERT INTO seen VALUES (?,?)");
    const cached = db.prepare("SELECT 1 FROM facts WHERE source=? AND id=? AND signature=?");
    const upsert = db.prepare(`INSERT INTO facts VALUES (?,?,?,?) ON CONFLICT(source,id)
      DO UPDATE SET body=excluded.body,signature=excluded.signature
      WHERE body<>excluded.body OR signature<>excluded.signature`);
    let changed = 0;
    const put: Put = (source, id, body, signature = "") => {
      seen.run(source, id);
      changed += upsert.run(source, id, JSON.stringify(body), signature).changes;
    };
    collectScheduled(options.scheduledDb, put);
    await collectSupervision(options.supervisionDir, put);
    collectCodeReviews(
      options.codeReviewsState ?? path.join(resolveStoragePaths().terminalCodeReviewsDir, "state.json"),
      put,
    );
    const incidents = readOnly(
      options.incidentsDb ?? path.join(options.stateRoot, "harness-evolution", "incidents.sqlite"),
    );
    if (incidents) {
      try {
        if (incidents.pragma("user_version", { simple: true }) !== 1)
          throw new Error("Unsupported incidents schema");
        for (const row of incidents
          .prepare("SELECT failureFingerprint,suite,status,prUrl,updatedAt FROM incidents")
          .iterate())
          put("incident", row.failureFingerprint, incidentSummary(row));
      } finally {
        incidents.close();
      }
    }
    collectEvolutionLedger(
      options.evolutionLedgerDb ?? path.join(options.stateRoot, "evolution-loop", "ledger.sqlite"),
      put,
    );
    await collectEvalFacts({
      put,
      unchanged(source, id, signature) {
        if (!cached.get(source, id, signature)) return false;
        seen.run(source, id);
        return true;
      },
    });
    const removed = db
      .prepare("DELETE FROM facts WHERE (source,id) NOT IN (SELECT source,id FROM seen)")
      .run().changes;
    const counts = db
      .prepare("SELECT source,count(*) count FROM facts GROUP BY source ORDER BY source")
      .all();
    db.exec("COMMIT");
    // The overview uses mtime as the successful-refresh heartbeat, including no-op refreshes.
    const refreshedAt = new Date();
    await utimes(file, refreshedAt, refreshedAt);
    return { schemaVersion: 1, changed, removed, counts };
  } finally {
    db.close();
  } // Closing an uncommitted transaction rolls back the whole refresh.
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv[2] === "--" ? process.argv.slice(3) : process.argv.slice(2);
  const { values } = parseArgs({
    args: argv,
    options: {
      "state-root": { type: "string" },
      "scheduled-db": { type: "string" },
      "supervision-dir": { type: "string" },
      "incidents-db": { type: "string" },
      "code-reviews-state": { type: "string" },
      "evolution-ledger-db": { type: "string" },
      instance: { type: "string" },
      "config-dir": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "pnpm harness-facts:refresh [--state-root <default ~/.runweave>] [--scheduled-db <file>] [--supervision-dir <dir>] [--incidents-db <file>] [--code-reviews-state <file>]\nEval sources use RUNWEAVE_EVAL_HOME or ~/.runweave/evals. Database sources default to this instance's configured paths.",
    );
  } else {
    const storagePaths = resolveStoragePaths();
    const result = await refreshHarnessFacts({
      incidentsDb: values["incidents-db"],
      stateRoot: values["state-root"] ?? path.join(homedir(), ".runweave"),
      scheduledDb: values["scheduled-db"] ?? resolveScheduledTaskStoragePaths().scheduledTasksDatabaseFile,
      supervisionDir:
        values["supervision-dir"] ?? path.join(storagePaths.browserProfileDir, "task-supervision"),
      codeReviewsState:
        values["code-reviews-state"] ?? path.join(storagePaths.terminalCodeReviewsDir, "state.json"),
      evolutionLedgerDb: values["evolution-ledger-db"],
    });
    console.log(JSON.stringify(result));
  }
}
