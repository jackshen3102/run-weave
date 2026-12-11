import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import type {
  DailyEvolutionCooledDownAlert,
  DailyEvolutionDeploymentSummary,
  DailyEvolutionLoopOverview,
  DailyEvolutionMergedPrItem,
  DailyEvolutionNorthStarTrendPoint,
} from "@runweave/shared/daily-overview";
import { runtimeBuildInfo } from "@runweave/shared/runtime-version";
import { harnessReviewUrl, type HarnessFactsOptions } from "./harness-facts-reader";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const TOTAL_EVOLUTION_SUITES = 10;

const EVOLUTION_SUITES = new Set([
  "task-supervision",
  "experience-memory",
  "runtime-status-triage",
  "skill-routing",
  "code-review-loop",
  "handoff-continuity",
  "subtask-orchestration",
  "trajectory-tracing",
  "agent-role-prompts",
  "runtime-quality",
]);

const ALLOWED_DISPLAY_SUITES = new Set([
  ...EVOLUTION_SUITES,
  "terminal-state",
]);

export type EvolutionLoopReaderOptions = Pick<
  HarnessFactsOptions,
  "harnessIndexPath" | "evolutionLedgerPath" | "configRoot" | "currentRevision"
>;

export function resolveEvolutionLedgerPath(options: EvolutionLoopReaderOptions): string {
  if (options.evolutionLedgerPath) return options.evolutionLedgerPath;
  if (options.configRoot) {
    return path.join(options.configRoot, "evolution-loop", "ledger.sqlite");
  }
  if (options.harnessIndexPath) {
    const inferredRoot = path.dirname(path.dirname(options.harnessIndexPath));
    return path.join(inferredRoot, "evolution-loop", "ledger.sqlite");
  }
  return path.join(homedir(), ".runweave", "evolution-loop", "ledger.sqlite");
}

function resolveLedgerPath(options: EvolutionLoopReaderOptions): string {
  return resolveEvolutionLedgerPath(options);
}

function sanitizeRevision(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[a-zA-Z0-9._-]{4,80}$/.test(trimmed) ? trimmed : null;
}

function sanitizePublicText(value: unknown, maxLen = 180): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value
    .replace(/\s+/g, " ")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{10,}|Bearer\s+\S+)\b/gi,
      "[redacted]",
    )
    .replace(/(?:\/Users\/|\/home\/|~\/\.runweave)[^\s'",;)}\]]*/gi, "[path]")
    .trim();
  if (!collapsed) return null;
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
}

function sanitizeIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sanitizeSuite(value: unknown): string {
  if (typeof value === "string" && ALLOWED_DISPLAY_SUITES.has(value)) return value;
  return "unknown";
}

function parseMetricsPoint(
  rawJson: unknown,
  fallbackDate: string,
): DailyEvolutionNorthStarTrendPoint | null {
  if (typeof rawJson !== "string" || !rawJson.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const dateRaw = typeof record.date === "string" ? record.date.trim() : "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : fallbackDate;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  return {
    date,
    crashFailureRate: finiteNumberOrNull(record.crashFailureRate),
    firstPassSuccessRate: finiteNumberOrNull(record.firstPassSuccessRate),
    coreInteractionP95Ms: finiteNumberOrNull(record.coreInteractionP95Ms),
    livingEvalCoverageRate: finiteNumberOrNull(record.livingEvalCoverageRate),
    livingEvalPassRate: finiteNumberOrNull(record.livingEvalPassRate),
    mttrMinutes: finiteNumberOrNull(record.mttrMinutes),
  };
}

export async function readEvolutionLoopOverview(
  options: EvolutionLoopReaderOptions,
  now: number,
): Promise<DailyEvolutionLoopOverview | undefined> {
  const ledgerPath = resolveLedgerPath(options);
  let modifiedIso: string | null = null;
  let db: Database.Database | undefined;
  try {
    try {
      modifiedIso = (await stat(ledgerPath)).mtime.toISOString();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return undefined;
    }

    db = new Database(ledgerPath, { readonly: true, fileMustExist: true, timeout: 10 });
    if (db.pragma("user_version", { simple: true }) !== 1) return undefined;

    const tables = new Set(
      (
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );

    let updatedAt: string | null = modifiedIso;
    const bumpUpdated = (value: unknown) => {
      const iso = sanitizeIso(value);
      if (iso && (!updatedAt || iso > updatedAt)) updatedAt = iso;
    };

    const nowIso = new Date(now).toISOString();
    const since24hIso = new Date(now - 24 * HOUR_MS).toISOString();
    const since7dIso = new Date(now - 7 * DAY_MS).toISOString();

    let harvestedCases24h = 0;
    let activeLivingCases = 0;
    let coveredSuites = 0;
    if (tables.has("living_cases")) {
      const harvestedRow = db
        .prepare(
          `SELECT COUNT(*) AS n FROM living_cases
           WHERE julianday(updated_at) BETWEEN julianday(?) AND julianday(?)`,
        )
        .get(since24hIso, nowIso) as { n?: number } | undefined;
      harvestedCases24h = Number(harvestedRow?.n ?? 0);

      const activeRows = db
        .prepare(
          `SELECT suite, COUNT(*) AS n, MAX(updated_at) AS max_updated
           FROM living_cases
           WHERE lifecycle = 'active'
           GROUP BY suite`,
        )
        .all() as Array<{ suite: string; n: number; max_updated: string | null }>;
      const coveredSet = new Set<string>();
      for (const row of activeRows) {
        const count = Number(row.n ?? 0);
        activeLivingCases += count;
        if (count > 0 && EVOLUTION_SUITES.has(row.suite)) coveredSet.add(row.suite);
        bumpUpdated(row.max_updated);
      }
      coveredSuites = Math.min(TOTAL_EVOLUTION_SUITES, coveredSet.size);
    }

    let frozenBadCommit: string | null = null;
    let freezeReason: string | null = null;
    if (tables.has("deploy_control")) {
      const ctrl = db
        .prepare(
          "SELECT frozen_bad_commit, freeze_reason, updated_at FROM deploy_control WHERE id = 1",
        )
        .get() as
        | { frozen_bad_commit: string | null; freeze_reason: string | null; updated_at: string | null }
        | undefined;
      if (ctrl) {
        frozenBadCommit = sanitizeRevision(ctrl.frozen_bad_commit);
        freezeReason = sanitizePublicText(ctrl.freeze_reason, 200);
        bumpUpdated(ctrl.updated_at);
      }
    }

    let latestDeployment: DailyEvolutionDeploymentSummary | null = null;
    let succeededRevision: string | null = null;
    const northStarByDate = new Map<string, DailyEvolutionNorthStarTrendPoint>();

    if (tables.has("deployments")) {
      const latestRow = db
        .prepare(
          `SELECT id, target_commit_sha, update_mode, status, health_revision,
                  rollback_reason, revert_pr_url, started_at, finished_at
           FROM deployments ORDER BY started_at DESC LIMIT 1`,
        )
        .get() as Record<string, unknown> | undefined;
      if (latestRow) {
        const startedAt = sanitizeIso(latestRow.started_at) ?? nowIso;
        const finishedAt = sanitizeIso(latestRow.finished_at);
        bumpUpdated(finishedAt ?? startedAt);
        latestDeployment = {
          id: sanitizePublicText(latestRow.id, 64) ?? "unknown",
          targetCommitSha: sanitizeRevision(latestRow.target_commit_sha) ?? "unknown",
          updateMode: sanitizePublicText(latestRow.update_mode, 32) ?? "auto",
          status: sanitizePublicText(latestRow.status, 32) ?? "unknown",
          healthRevision: sanitizeRevision(latestRow.health_revision),
          rollbackReason: sanitizePublicText(latestRow.rollback_reason, 200),
          revertPrUrl: harnessReviewUrl(latestRow.revert_pr_url),
          startedAt,
          finishedAt,
        };
      }

      const succeededRow = db
        .prepare(
          `SELECT health_revision, target_commit_sha FROM deployments
           WHERE status = 'succeeded'
           ORDER BY coalesce(finished_at, started_at) DESC LIMIT 1`,
        )
        .get() as { health_revision: string | null; target_commit_sha: string | null } | undefined;
      succeededRevision =
        sanitizeRevision(succeededRow?.health_revision) ??
        sanitizeRevision(succeededRow?.target_commit_sha);

      const metricRows = db
        .prepare(
          `SELECT started_at, pre_metrics_json, post_metrics_json
           FROM deployments
           WHERE julianday(started_at) >= julianday(?)
             AND (post_metrics_json IS NOT NULL OR pre_metrics_json IS NOT NULL)
           ORDER BY started_at ASC`,
        )
        .all(since7dIso) as Array<{
        started_at: string;
        pre_metrics_json: string | null;
        post_metrics_json: string | null;
      }>;
      for (const row of metricRows) {
        const fallbackDate = sanitizeIso(row.started_at)?.slice(0, 10) ?? "";
        const pre = parseMetricsPoint(row.pre_metrics_json, fallbackDate);
        if (pre) northStarByDate.set(pre.date, pre);
        const post = parseMetricsPoint(row.post_metrics_json, fallbackDate);
        if (post) northStarByDate.set(post.date, post);
      }
    }

    const mergedPrs: DailyEvolutionMergedPrItem[] = [];
    let cooledDownCount = 0;
    const cooledDownAlerts: DailyEvolutionCooledDownAlert[] = [];

    if (tables.has("issues")) {
      const mergedRows = db
        .prepare(
          `SELECT pr_number, pr_url, suite, title, merge_commit_sha, status, updated_at
           FROM issues
           WHERE status IN ('merged', 'deploying', 'deployed_observing', 'verified')
             AND (pr_number IS NOT NULL OR pr_url IS NOT NULL OR merge_commit_sha IS NOT NULL)
           ORDER BY updated_at DESC
           LIMIT 10`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of mergedRows) {
        const suite = sanitizeSuite(row.suite);
        const itemUpdatedAt = sanitizeIso(row.updated_at) ?? nowIso;
        bumpUpdated(itemUpdatedAt);
        const rawPrNum = Number(row.pr_number);
        mergedPrs.push({
          prNumber: Number.isSafeInteger(rawPrNum) && rawPrNum > 0 ? rawPrNum : null,
          prUrl: harnessReviewUrl(row.pr_url),
          suite,
          title: sanitizePublicText(row.title, 140) ?? suite,
          mergeCommitSha: sanitizeRevision(row.merge_commit_sha),
          status: sanitizePublicText(row.status, 32) ?? "merged",
          updatedAt: itemUpdatedAt,
        });
      }

      const cooledCountRow = db
        .prepare("SELECT COUNT(*) AS n FROM issues WHERE status = 'cooled_down'")
        .get() as { n?: number } | undefined;
      cooledDownCount = Number(cooledCountRow?.n ?? 0);

      const cooledRows = db
        .prepare(
          `SELECT fingerprint, suite, title, block_reason, pr_url, cooldown_until, attempt_count, updated_at
           FROM issues
           WHERE status = 'cooled_down'
           ORDER BY
             CASE
               WHEN lower(coalesce(block_reason, '')) LIKE '%protection%'
                 OR lower(coalesce(block_reason, '')) LIKE '%review_required%'
                 OR lower(coalesce(block_reason, '')) LIKE '%changes_requested%'
                 OR lower(coalesce(block_reason, '')) LIKE '%blocked%'
               THEN 0 ELSE 1
             END ASC,
             priority_score DESC,
             attempt_count DESC,
             updated_at DESC
           LIMIT 10`,
        )
        .all() as Array<Record<string, unknown>>;
      for (const row of cooledRows) {
        bumpUpdated(row.updated_at);
        const fp = sanitizeRevision(row.fingerprint) ?? String(row.fingerprint ?? "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64);
        const rawAttempts = Number(row.attempt_count ?? 0);
        cooledDownAlerts.push({
          fingerprint: fp || "unknown",
          suite: sanitizeSuite(row.suite),
          title: sanitizePublicText(row.title, 140) ?? "Auto-evolution issue",
          blockReason: sanitizePublicText(row.block_reason, 180),
          prUrl: harnessReviewUrl(row.pr_url),
          cooldownUntil: sanitizeIso(row.cooldown_until),
          attemptCount: Number.isSafeInteger(rawAttempts) && rawAttempts >= 0 ? rawAttempts : 0,
        });
      }
    }

    const currentRevision =
      sanitizeRevision(options.currentRevision) ??
      succeededRevision ??
      sanitizeRevision(runtimeBuildInfo().sourceRevision) ??
      null;

    const northStar7d = [...northStarByDate.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-7);

    return {
      updatedAt,
      harvestedCases24h,
      activeLivingCases,
      coveredSuites,
      totalSuites: TOTAL_EVOLUTION_SUITES,
      currentRevision,
      frozenBadCommit,
      freezeReason,
      mergedPrs,
      latestDeployment,
      northStar7d,
      cooledDownCount,
      cooledDownAlerts,
    };
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}
