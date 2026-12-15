import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveTriggerRunId, runDetachedDeployment, spawnDetachedDeployer } from "./deployer/index.mts";
import { verifyDeployedObservingIssues } from "./deployer/live-verifier.mts";
import { runEvolutionHarvest } from "./harvester/index.mts";
import { getLivingCorpusStatus, runCorpusMetabolism } from "./harvester/living-corpus.mts";
import {
  openReadonlySqlite,
  resolveEvolutionEvalHome,
  resolveEvolutionStateRoot,
} from "./harvester/paths.mts";
import {
  defaultEvolutionLedgerPath,
  openEvolutionLedger,
  resolveEvolutionRepoRoot,
  type EvolutionLedgerStore,
} from "./ledger/store.mts";
import { runWeeklyAblation } from "./metabolism/ablation.mts";
import { runLivingEvalReplay } from "./metabolism/eval-replay.mts";
import { computeNorthStarMetrics, evaluatePostDeployNorthStar } from "./metabolism/north-star.mts";
import { auditOverdueObservingFromSqlite } from "./quality-observing-audit.mts";
import { shipRepairPr, syncOpenPrs, type ShipPrOptions, type ShipPrResult } from "./repair/pr-shipper.mts";
import type { EvalRunnerOutcome } from "./repair/verify.mts";
import { runRepairForIssue, type RepairWorkerOptions } from "./repair/worker.mts";
import {
  buildCycleOrDailyHumanSummary,
  buildLeaseBusyHumanSummary,
  buildSimpleCommandHumanSummary,
  buildWeeklyHumanSummary,
  collectLedgerQueueSnapshot,
  type HumanSummary,
  type OverdueObservingReminder,
  type RepairBatchSummary,
  type RepairSummaryEntry,
} from "./summary.mts";
import type { EvolutionIssueRecord, IssueStatus, LeaseRecord } from "./types.mts";

export const DAILY_REPAIR_BATCH_BUDGET_MS = 60 * 60 * 1000;
export const CYCLE_REPAIR_BATCH_BUDGET_MS = 30 * 60 * 1000;
export const DAILY_TOTAL_RUN_CEILING_MS = 100 * 60 * 1000;
export const DAILY_DEFAULT_WAIT_LEASE_SECONDS = 2400;

export interface EvolutionCliDeps {
  spawnDeployer?: typeof spawnDetachedDeployer;
  repairBudgetMs?: number;
  workerOptions?: Partial<RepairWorkerOptions>;
  shipOptions?: Partial<ShipPrOptions>;
}

export type EvolutionSubcommand = "harvest" | "evaluate" | "cycle" | "daily" | "weekly" | "deploy" | "status";

export interface EvolutionCliArgs {
  subcommand: EvolutionSubcommand;
  stateRoot?: string;
  evalHome?: string;
  ledgerPath?: string;
  profileDir?: string;
  repoRoot?: string;
  limit?: number;
  dryRun: boolean;
  json: boolean;
  detached: boolean;
  triggerRunId?: string;
  healthUrl?: string;
  suite?: string;
  mode: "replay" | "full";
  waitLeaseSeconds?: number;
}

const VALID_SUBCOMMANDS = new Set<EvolutionSubcommand>([
  "harvest", "evaluate", "cycle", "daily", "weekly", "deploy", "status",
]);

export function parseEvolutionCliArgs(argv: string[]): EvolutionCliArgs {
  const cleaned = argv.filter((a) => a !== "--");
  const first = cleaned[0] as EvolutionSubcommand | undefined;
  const subcommand: EvolutionSubcommand = first && VALID_SUBCOMMANDS.has(first) ? first : "status";
  const startIdx = first && VALID_SUBCOMMANDS.has(first) ? 1 : 0;

  const parsed: EvolutionCliArgs = {
    subcommand,
    dryRun: false,
    json: false,
    detached: false,
    mode: "replay",
  };

  for (let i = startIdx; i < cleaned.length; i += 1) {
    const arg = cleaned[i]!;
    const nextVal = () => {
      const val = cleaned[i + 1];
      if (!val) throw new Error(`${arg} requires a value`);
      i += 1;
      return val;
    };
    if (arg === "--state-root") parsed.stateRoot = nextVal();
    else if (arg === "--eval-home") parsed.evalHome = nextVal();
    else if (arg === "--ledger" || arg === "--ledger-path") parsed.ledgerPath = nextVal();
    else if (arg === "--profile-dir") parsed.profileDir = nextVal();
    else if (arg === "--repo-root") parsed.repoRoot = nextVal();
    else if (arg === "--limit") parsed.limit = Math.max(1, Number.parseInt(nextVal(), 10) || 1);
    else if (arg === "--wait-lease-seconds") parsed.waitLeaseSeconds = Math.max(0, Number.parseInt(nextVal(), 10) || 0);
    else if (arg === "--trigger-run-id" || arg === "--exclude-run-id") parsed.triggerRunId = nextVal();
    else if (arg === "--health-url") parsed.healthUrl = nextVal();
    else if (arg === "--suite") parsed.suite = nextVal();
    else if (arg === "--mode") parsed.mode = nextVal() === "full" ? "full" : "replay";
    else if (arg === "--dry-run") parsed.dryRun = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--detached") parsed.detached = true;
    else if (arg === "--help" || arg === "-h") {
      throw new Error("Usage: evolution-loop <harvest|evaluate|cycle|daily|weekly|deploy|status> [--state-root <dir>] [--eval-home <dir>] [--ledger <path>] [--limit <n>] [--dry-run] [--detached] [--json]");
    }
  }
  return parsed;
}

function readActiveLeases(ledgerPath: string, nowIso: string): LeaseRecord[] {
  const db = openReadonlySqlite(ledgerPath);
  if (!db) return [];
  try {
    const rows = db
      .prepare("SELECT * FROM leases WHERE expires_at > ? ORDER BY lease_key ASC")
      .all(nowIso) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      leaseKey: String(r.lease_key),
      ownerPid: Number(r.owner_pid),
      ownerToken: String(r.owner_token),
      acquiredAt: String(r.acquired_at),
      heartbeatAt: String(r.heartbeat_at),
      expiresAt: String(r.expires_at),
    }));
  } catch {
    return [];
  } finally {
    db.close();
  }
}

async function acquireGlobalCycleLease(
  ledger: EvolutionLedgerStore,
  maxWaitMs: number,
  ttlSeconds = 180,
  commandPrefix?: string,
): Promise<
  | { acquired: true; ownerToken: string }
  | { acquired: false; holder: LeaseRecord; yieldedTo?: "daily" }
> {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  while (true) {
    const res = ledger.acquireLease("cycle:global", ttlSeconds, new Date().toISOString(), commandPrefix);
    if (res.acquired) return { acquired: true, ownerToken: res.ownerToken };
    if (commandPrefix === "cycle" && res.holder.ownerToken.startsWith("daily:")) {
      return { acquired: false, holder: res.holder, yieldedTo: "daily" };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { acquired: false, holder: res.holder };
    await new Promise((resolve) => setTimeout(resolve, Math.min(5_000, remaining)));
  }
}

function buildStatusSummary(ledger: EvolutionLedgerStore, stateRoot: string, evalHome: string) {
  const nowIso = new Date().toISOString();
  const allIssues = ledger.listIssues({ limit: 5000 });
  const issuesByStatus: Partial<Record<IssueStatus, number>> = {};
  for (const issue of allIssues) {
    issuesByStatus[issue.status] = (issuesByStatus[issue.status] ?? 0) + 1;
  }
  const livingCorpus = getLivingCorpusStatus({ evalHome, stateRoot, ledger });
  const snapshot = collectLedgerQueueSnapshot(ledger);
  const humanSummary = buildSimpleCommandHumanSummary({
    command: "status",
    totalIssues: allIssues.length,
    livingCorpus,
    snapshot,
  });
  return {
    schemaVersion: 1,
    command: "status",
    humanSummary,
    generatedAt: nowIso,
    stateRoot,
    evalHome,
    ledgerPath: ledger.ledgerPath,
    totalIssues: allIssues.length,
    openPrCount: ledger.countOpenPrIssues(),
    issuesByStatus,
    livingCorpus,
    deployControl: ledger.getDeployControl(),
    latestDeployment: ledger.getLatestDeployment(),
    recentAblations: ledger.listAblationRuns(10),
    activeLeases: readActiveLeases(ledger.ledgerPath, nowIso),
  };
}

async function runEvaluateCommand(
  ledger: EvolutionLedgerStore,
  args: EvolutionCliArgs,
  repoRoot: string,
  evalHome: string,
) {
  return runLivingEvalReplay(ledger, {
    repoRoot,
    evalHome,
    suite: args.suite,
    mode: args.mode,
    dryRun: args.dryRun,
  });
}

export function selectRepairCandidates(
  ledger: EvolutionLedgerStore,
  maxIssues: number,
  p0Only: boolean,
): EvolutionIssueRecord[] {
  const actionable = ledger
    .listIssues({ status: ["reopened_regression", "detected", "case_ready"], limit: 200 })
    .filter((issue) => {
      if (p0Only && issue.priorityScore < 500 && issue.status !== "reopened_regression") {
        return false;
      }
      if (issue.status !== "reopened_regression" && issue.livingCaseId) {
        const lc = ledger.getLivingCase(issue.livingCaseId);
        if (lc?.lifecycle === "archived" && issue.lastSeenAt <= lc.lastSeenProdAt) {
          return false;
        }
      }
      return true;
    });

  const deferredCapped =
    ledger.countOpenPrIssues() < 3
      ? ledger
          .listIssues({ status: "fixing", limit: 50 })
          .filter(
            (issue) =>
              issue.branchName !== null &&
              issue.prNumber === null &&
              issue.blockReason === "flow_control_capped",
          )
      : [];

  return [...deferredCapped, ...actionable]
    .sort((a, b) => b.priorityScore - a.priorityScore || b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, maxIssues);
}

export async function runRepairAndShipBatch(
  ledger: EvolutionLedgerStore,
  args: EvolutionCliArgs,
  repoRoot: string,
  evalHome: string,
  maxIssues: number,
  p0Only: boolean,
  options?: {
    batchBudgetMs?: number;
    deadlineMs?: number;
    workerOptions?: Partial<RepairWorkerOptions>;
    shipOptions?: Partial<ShipPrOptions>;
  },
): Promise<RepairBatchSummary> {
  const candidates = selectRepairCandidates(ledger, maxIssues, p0Only);

  if (args.dryRun) {
    return {
      selected: candidates.map((c) => ({ fingerprint: c.fingerprint, title: c.title, suite: c.suite, status: c.status, priorityScore: c.priorityScore })),
      repaired: [],
      shipped: [],
    };
  }

  const defaultBudgetMs = args.subcommand === "daily" ? DAILY_REPAIR_BATCH_BUDGET_MS : CYCLE_REPAIR_BATCH_BUDGET_MS;
  const effectiveBudgetMs = Math.max(0, options?.batchBudgetMs ?? defaultBudgetMs);
  const rawDeadlineMs = Date.now() + effectiveBudgetMs;
  const deadlineMs =
    options?.deadlineMs !== undefined ? Math.min(rawDeadlineMs, options.deadlineMs) : rawDeadlineMs;
  const minIssueStartReserveMs = Math.min(120_000, Math.floor(effectiveBudgetMs / 5));
  const baselineSuiteCache = new Map<string, EvalRunnerOutcome>();

  const repaired: RepairSummaryEntry[] = [];
  const shipped: ShipPrResult[] = [];
  const skippedDueToBudget: string[] = [];
  for (const issue of candidates) {
    if (deadlineMs - Date.now() < minIssueStartReserveMs) {
      skippedDueToBudget.push(issue.fingerprint);
      continue;
    }
    const repairRes = await runRepairForIssue(ledger, issue, {
      ...options?.workerOptions,
      repoRoot,
      evalHome,
      keepLeaseOnReady: true,
      deadlineMs,
      baselineSuiteCache,
    });
    repaired.push({
      fingerprint: issue.fingerprint,
      title: issue.title,
      suite: issue.suite,
      status: repairRes.status,
      ...(repairRes.status === "cooled_down"
        ? { blockReason: repairRes.blockReason, cooldownUntil: repairRes.cooldownUntil }
        : {}),
    });
    if (repairRes.status === "ready_for_pr") {
      const shipRes = await shipRepairPr(ledger, issue, repairRes.worktree, {
        ...options?.shipOptions,
        repoRoot,
      });
      shipped.push(shipRes);
    }
  }
  return {
    selected: candidates.map((c) => c.fingerprint),
    repaired,
    shipped,
    ...(skippedDueToBudget.length > 0 ? { skippedDueToBudget } : {}),
  };
}

export async function runEvolutionCli(
  argv: string[],
  deps?: EvolutionCliDeps,
): Promise<Record<string, unknown>> {
  const args = parseEvolutionCliArgs(argv);
  const stateRoot = resolveEvolutionStateRoot(args.stateRoot);
  const evalHome = resolveEvolutionEvalHome(args.evalHome, stateRoot);
  const repoRoot = path.resolve(args.repoRoot ?? resolveEvolutionRepoRoot());
  const ledgerPath = args.ledgerPath ? path.resolve(args.ledgerPath) : defaultEvolutionLedgerPath(stateRoot);
  const effectiveTriggerRunId = resolveTriggerRunId(args.triggerRunId, process.env);
  const spawnDeployer = deps?.spawnDeployer ?? spawnDetachedDeployer;

  if (args.subcommand === "deploy" && args.detached) {
    const spawned = spawnDeployer({
      repoRoot,
      stateRoot,
      ledgerPath,
      triggerRunId: effectiveTriggerRunId,
      ...(args.healthUrl ? { extraArgs: ["--health-url", args.healthUrl] } : {}),
    });
    return {
      command: "deploy",
      status: "spawned_detached",
      humanSummary: buildSimpleCommandHumanSummary({ command: "deploy", spawned }),
      ...spawned,
    };
  }

  const ledger = openEvolutionLedger(ledgerPath, { repoRoot });
  try {
    if (args.subcommand === "status") {
      return buildStatusSummary(ledger, stateRoot, evalHome);
    }

    if (args.subcommand === "harvest") {
      const harvest = runEvolutionHarvest({ stateRoot, evalHome, profileDir: args.profileDir, repoRoot, ledger });
      const liveVerification = await verifyDeployedObservingIssues(ledger, { healthUrl: args.healthUrl, repoDir: repoRoot });
      const humanSummary = buildSimpleCommandHumanSummary({
        command: "harvest",
        harvest,
        liveVerification,
        snapshot: collectLedgerQueueSnapshot(ledger),
      });
      return { command: "harvest", humanSummary, harvest, liveVerification };
    }

    if (args.subcommand === "evaluate") {
      const evaluated = await runEvaluateCommand(ledger, args, repoRoot, evalHome);
      const humanSummary = buildSimpleCommandHumanSummary({
        command: "evaluate",
        evaluate: evaluated,
        snapshot: collectLedgerQueueSnapshot(ledger),
      });
      return { ...(evaluated as unknown as Record<string, unknown>), humanSummary };
    }

    if (args.subcommand === "deploy") {
      if (args.dryRun) {
        const pendingMergedIssues = ledger.listIssues({ status: "merged" }).map((i) => i.fingerprint);
        const humanSummary = buildSimpleCommandHumanSummary({
          command: "deploy",
          dryRun: true,
          pendingCount: pendingMergedIssues.length,
          snapshot: collectLedgerQueueSnapshot(ledger),
        });
        return {
          command: "deploy",
          dryRun: true,
          humanSummary,
          triggerRunId: effectiveTriggerRunId ?? null,
          deployControl: ledger.getDeployControl(),
          pendingMergedIssues,
        };
      }
      const preMetrics = computeNorthStarMetrics(ledger, { stateRoot, evalHome, profileDir: args.profileDir });
      const result = await runDetachedDeployment(ledger, {
        repoRoot,
        stateRoot,
        triggerRunId: effectiveTriggerRunId,
        healthUrl: args.healthUrl,
        preMetrics,
      });
      const humanSummary = buildSimpleCommandHumanSummary({ command: "deploy", result });
      return { command: "deploy", humanSummary, result };
    }

    // cycle, daily, weekly all require cycle:global exclusive lease.
    const runStartedAtMs = Date.now();
    const waitMs =
      args.subcommand === "daily"
        ? (args.waitLeaseSeconds ?? DAILY_DEFAULT_WAIT_LEASE_SECONDS) * 1000
        : (args.waitLeaseSeconds ?? 0) * 1000;
    const lease = await acquireGlobalCycleLease(ledger, waitMs, 180, args.subcommand);
    if (!lease.acquired) {
      return {
        command: args.subcommand,
        status: "lease_busy",
        ...(lease.yieldedTo ? { yieldedTo: lease.yieldedTo } : {}),
        humanSummary: buildLeaseBusyHumanSummary(args.subcommand, lease.holder, lease.yieldedTo),
        holder: lease.holder,
      };
    }
    const heartbeat = setInterval(() => {
      try { ledger.heartbeatLease("cycle:global", lease.ownerToken, 180); } catch { /* ignore */ }
    }, 60_000);
    heartbeat.unref();

    try {
      if (args.subcommand === "weekly") {
        const metabolism = runCorpusMetabolism(ledger, { evalHome, stateRoot, repoRoot });
        const harvest = runEvolutionHarvest({ stateRoot, evalHome, profileDir: args.profileDir, repoRoot, ledger });
        const northStar = computeNorthStarMetrics(ledger, { stateRoot, evalHome, profileDir: args.profileDir });
        const ablation = await runWeeklyAblation(ledger, {
          repoRoot,
          evalHome,
          limit: args.limit ?? 1,
          dryRun: args.dryRun,
        });
        const humanSummary = buildWeeklyHumanSummary({
          dryRun: args.dryRun,
          metabolism,
          harvest,
          northStar,
          ablation,
          snapshot: collectLedgerQueueSnapshot(ledger),
        });
        return { command: "weekly", dryRun: args.dryRun, humanSummary, metabolism, harvest, northStar, ablation };
      }

      const woken = ledger.wakeExpiredCooldowns();
      const harvest = runEvolutionHarvest({ stateRoot, evalHome, profileDir: args.profileDir, repoRoot, ledger });
      const liveVerification = await verifyDeployedObservingIssues(ledger, { healthUrl: args.healthUrl, repoDir: repoRoot });
      const evaluate = await runEvaluateCommand(ledger, args, repoRoot, evalHome);

      let northStar = null;
      let postDeployCheck = null;
      if (args.subcommand === "daily") {
        const latestDep = ledger.getLatestDeployment();
        if (latestDep && latestDep.status === "succeeded") {
          postDeployCheck = await evaluatePostDeployNorthStar(ledger, latestDep.id, {
            stateRoot, evalHome, profileDir: args.profileDir, repoRoot,
          });
        }
        northStar = postDeployCheck?.postMetrics ?? computeNorthStarMetrics(ledger, { stateRoot, evalHome, profileDir: args.profileDir });
      }

      const prSync = args.dryRun ? [] : await syncOpenPrs(ledger, { ...deps?.shipOptions, repoRoot });
      const batchLimit = args.limit ?? (args.subcommand === "daily" ? 3 : 1);
      const batchBudgetMs =
        deps?.repairBudgetMs ??
        (args.subcommand === "daily" ? DAILY_REPAIR_BATCH_BUDGET_MS : CYCLE_REPAIR_BATCH_BUDGET_MS);
      const runCeilingDeadlineMs =
        args.subcommand === "daily" ? runStartedAtMs + DAILY_TOTAL_RUN_CEILING_MS : undefined;
      const repairs = await runRepairAndShipBatch(
        ledger,
        args,
        repoRoot,
        evalHome,
        batchLimit,
        args.subcommand === "cycle",
        {
          batchBudgetMs,
          deadlineMs: runCeilingDeadlineMs,
          workerOptions: deps?.workerOptions,
          shipOptions: deps?.shipOptions,
        },
      );

      let overdueObserving: OverdueObservingReminder | null = null;
      if (args.subcommand === "daily") {
        try {
          const auditReport = auditOverdueObservingFromSqlite({
            stateRoot,
            profileDir: args.profileDir,
            repoRoot,
            ledger,
          });
          if (auditReport) {
            overdueObserving = {
              overdueTotal: auditReport.overdueTotal,
              noRecurrenceClosableCount: auditReport.noRecurrenceClosableCount,
              needsReviewCount: auditReport.needsReviewCount,
              stillRecurringCount: auditReport.stillRecurringCount,
            };
          }
        } catch {
          // best-effort read-only reminder; never block daily run
        }
      }

      let deploySpawned: Record<string, unknown> | null = null;
      const mergedReady = ledger.listIssues({ status: "merged" });
      const deployControl = ledger.getDeployControl();
      const hasDeployableMerged =
        mergedReady.length > 0 &&
        (!deployControl.frozenBadCommit ||
          mergedReady.some(
            (issue) => !issue.mergeCommitSha || issue.mergeCommitSha !== deployControl.frozenBadCommit,
          ));
      if (!args.dryRun && hasDeployableMerged) {
        deploySpawned = spawnDeployer({
          repoRoot,
          stateRoot,
          ledgerPath,
          triggerRunId: effectiveTriggerRunId,
          ...(args.healthUrl ? { extraArgs: ["--health-url", args.healthUrl] } : {}),
        });
      }

      const humanSummary = buildCycleOrDailyHumanSummary({
        command: args.subcommand,
        dryRun: args.dryRun,
        harvest,
        liveVerification,
        evaluate,
        northStar,
        postDeployCheck,
        prSync,
        repairs,
        deploySpawned,
        snapshot: collectLedgerQueueSnapshot(ledger),
        overdueObserving,
      });

      return {
        command: args.subcommand,
        dryRun: args.dryRun,
        humanSummary,
        wokenFromCooldown: woken.map((w) => w.fingerprint),
        harvest,
        liveVerification,
        evaluate,
        ...(northStar ? { northStar, postDeployCheck } : {}),
        ...(overdueObserving ? { overdueObserving } : {}),
        prSync,
        repairs,
        deploySpawned,
      };
    } finally {
      clearInterval(heartbeat);
      ledger.releaseLease("cycle:global", lease.ownerToken);
    }
  } finally {
    ledger.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const wantJson = argv.includes("--json");
  runEvolutionCli(argv)
    .then((result) => {
      if (wantJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        const summary = result.humanSummary as HumanSummary | undefined;
        if (summary?.markdown) {
          process.stdout.write(`${summary.markdown}\n`);
        } else {
          const cmd = String(result.command ?? "evolution-loop");
          process.stdout.write(`[evolution-loop:${cmd}] ${JSON.stringify(result)}\n`);
        }
      }
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (wantJson) {
        process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
      } else {
        console.error(`[evolution-loop] error: ${message}`);
      }
      process.exitCode = 1;
    });
}
