import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveScheduledTaskStoragePaths, resolveStoragePaths } from "../../backend/src/utils/path.ts";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";
import { harvestIncidents } from "./incidents.mts";
import { manifest, openIncidentDb, stateHome } from "./private-store.mts";
import { acquireLease } from "./lease.mts";
import { openPrs } from "./commands.mts";
import { syncPrStates, verifyDeployedIncidents, stableHealth } from "./post-merge-verifier.mts";
import { advanceRepair, type RepairOptions } from "./pr-flow.mts";

import { findMainCheckout, prepareCandidate, preparationCounts } from "./candidate-prep.mts";

export const LEGACY_DEPRECATED_MODES = ["observe", "pr_only"] as const;
export const AUTONOMOUS_MIGRATION_HINT =
  "Legacy harness-evolution modes (observe/pr_only) are deprecated. Use the unified autonomous evolution loop: `pnpm evolution-loop -- cycle|daily|weekly|deploy|harvest|status`.";

export function resolveEvolutionLoopCliPath(repoRoot?: string): string {
  if (repoRoot) {
    const candidate = path.resolve(repoRoot, "scripts", "evolution-loop", "cli.mts");
    if (existsSync(candidate)) return candidate;
  }
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "evolution-loop",
    "cli.mts",
  );
}

export function forwardToEvolutionLoop(
  subcommand: string,
  extraArgs: string[],
  repoRoot: string,
) {
  const cliPath = resolveEvolutionLoopCliPath(repoRoot);
  if (!existsSync(cliPath)) {
    return {
      delegated: false as const,
      cliPath,
      status: "migration_required" as const,
      message: AUTONOMOUS_MIGRATION_HINT,
    };
  }
  const backendDir = path.resolve(path.dirname(cliPath), "..", "..", "backend");
  const child = spawnSync(
    "pnpm",
    ["--dir", backendDir, "exec", "tsx", cliPath, subcommand, ...extraArgs],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (child.status !== 0) {
    throw new Error(
      `evolution-loop ${subcommand} failed (exit ${child.status ?? 1}): ${(child.stderr || child.stdout || "").trim()}`,
    );
  }
  let parsed: unknown = child.stdout.trim();
  if (typeof parsed === "string" && parsed) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      // Preserve raw stdout when non-JSON output is returned.
    }
  }
  return {
    delegated: true as const,
    cliPath,
    status: "delegated" as const,
    result: parsed,
  };
}

export interface CycleOptions extends RepairOptions {
  mode?: string;
  stateRoot?: string;
  repo?: string;
  scheduledDb?: string;
  supervisionDir?: string;
  codeReviewsState?: string;
  health?: string;
  requiredRuns?: number;
  maxPrepareCandidates?: number;
}
export async function cycle(
  options: CycleOptions = {},
  operation: "cycle" | "sync-prs" | "verify-deploy" = "cycle",
) {
  const mode = options.mode ?? "observe";
  if (mode === "off") return { mode, status: "off" };
  const root = options.stateRoot ?? stateHome(),
    repo = options.repo ?? manifest.resolveRepoRoot();
  if (mode === "autonomous") {
    const mappedCommand =
      operation === "verify-deploy"
        ? "deploy"
        : operation === "sync-prs"
          ? "status"
          : "cycle";
    const forwardArgs = ["--json"];
    if (options.stateRoot) forwardArgs.push("--state-root", options.stateRoot);
    const forwarded = forwardToEvolutionLoop(mappedCommand, forwardArgs, repo);
    return {
      mode,
      command: mappedCommand,
      delegatedTo: "scripts/evolution-loop/cli.mts",
      status: forwarded.status,
      ...(forwarded.delegated
        ? { result: forwarded.result }
        : { message: forwarded.message }),
    };
  }
  if (mode !== "observe" && mode !== "pr_only") throw new Error("Unknown cycle mode");
  console.warn(
    `[harness-evolution] DEPRECATED: mode="${mode}" is legacy compatibility only. ${AUTONOMOUS_MIGRATION_HINT}`,
  );
  const db = openIncidentDb(root);
  try {
    const lease = acquireLease(db);
    if (!lease) return { mode, status: "lease_busy" };
    try {
      const storagePaths = resolveStoragePaths();
      const sources = {
        stateRoot: root,
        scheduledDb: options.scheduledDb ?? resolveScheduledTaskStoragePaths().scheduledTasksDatabaseFile,
        supervisionDir:
          options.supervisionDir ?? path.join(storagePaths.browserProfileDir, "task-supervision"),
        codeReviewsState:
          options.codeReviewsState ?? path.join(storagePaths.terminalCodeReviewsDir, "state.json"),
      };
      const refresh = () => refreshHarnessFacts(sources);
      const verify = () =>
        verifyDeployedIncidents(
          db,
          repo,
          path.join(root, "harness-facts", "index.sqlite"),
          options.health ?? stableHealth,
          options.requiredRuns ?? 5,
          lease,
        );
      if (operation === "sync-prs") {
        const prs = await syncPrStates(db, repo, lease);
        await refresh();
        return { status: "synced", prs };
      }
      if (operation === "verify-deploy") {
        await refresh();
        const deployment = await verify();
        await refresh();
        return { status: "observed", deployment };
      }
      let latest = await refresh();
      lease.check();
      const harvested = harvestIncidents({ stateRoot: root });
      const inventory = await openPrs(repo);
      const prs = await syncPrStates(db, repo, lease);
      const deployment = await verify();
      lease.check();
      let repair: { status: string } = { status: "observe_only" };
      let preparationBlocks: Record<string, number> = {};
      let preparation = preparationCounts();
      try {
        if (mode === "pr_only") {
          const available = inventory.length < (options.maxOpenPrs ?? 2);
          const verifier = available ? await findMainCheckout(repo) : undefined;
          const ready = () =>
            options.fingerprint
              ? db
                  .prepare(
                    "SELECT 1 FROM incidents WHERE status IN ('reproduced','fix_in_progress','active_regression') AND failureFingerprint = ? LIMIT 1",
                  )
                  .get(options.fingerprint)
              : db
                  .prepare(
                    "SELECT 1 FROM incidents WHERE status IN ('reproduced','fix_in_progress','active_regression') LIMIT 1",
                  )
                  .get();
          if (available && !ready()) {
            const prepared = await prepareCandidate(
              db,
              verifier ?? repo,
              lease,
              { ...options, ...sources },
              verifier,
            );
            preparation = prepared.counts;
            preparationBlocks = prepared.blocked;
          }
          repair =
            available && ready() && !verifier
              ? { status: "requires_clean_main" }
              : await advanceRepair(db, verifier ?? repo, inventory, lease, options);
        }
      } finally {
        lease.check();
        latest = await refresh();
      }
      const states = db
        .prepare("SELECT status,count(*) n FROM incidents GROUP BY status ORDER BY status")
        .all();
      return {
        mode,
        status: mode === "observe" ? "observed" : repair.status,
        sourceCounts: Object.fromEntries(
          latest.counts.map((r: { source: string; count: number }) => [r.source, r.count]),
        ),
        incidents: harvested.length,
        states: Object.fromEntries(states.map((r) => [String(r.status), Number(r.n)])),
        openAutoPrs: inventory.length,
        prs,
        deployment,
        preparation,
        ...(Object.keys(preparationBlocks).length ? { preparationBlocks } : {}),
        repair,
      };
    } finally {
      lease.release();
    }
  } finally {
    db.close();
  }
}
