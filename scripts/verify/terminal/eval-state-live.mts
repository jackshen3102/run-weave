/**
 * Layer 3 Live Multi-Agent Terminal State Evaluation Harness (S1–S8).
 *
 * Refuses to execute destructive scenarios against Stable (port 5001) with
 * exit code 2 unless --allow-non-destructive-only is explicitly supplied.
 *
 * Usage:
 *   pnpm terminal:eval-state-live -- --target http://127.0.0.1:<dev-port> --mode quick
 *   pnpm terminal:eval-state-live -- --target http://127.0.0.1:<dev-port> --mode full --max-calls 24
 */
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ConfigurationStore,
  resolveConfigurationContext,
} from "../../../packages/config-node/src/index";
import {
  apiRequest,
  emptyVeto,
  runScenarioById,
  type LiveEvalContext,
  type ScenarioTrialResult,
} from "./eval-state-scenarios.mts";

const QUICK_SCENARIOS = [
  "S1-codex-full-cycle",
  "S2-agy-full-cycle",
  "S2b-agy-shell-wrapper",
  "S4-multipane-isolation",
  "S7-codex-multi-agent-live",
];

const FULL_SCENARIOS = [
  "S1-codex-full-cycle",
  "S2-agy-full-cycle",
  "S2b-agy-shell-wrapper",
  "S3-other-agents-probe",
  "S4-multipane-isolation",
  "S5a-backend-restart-recovery",
  "S5b-tmux-cold-recovery",
  "S5c-hook-loss-reconciliation",
  "S7-codex-multi-agent-live",
  "S8-agy-multi-agent-and-delegation-live",
];

const PASS3_SCENARIOS = new Set([
  "S1-codex-full-cycle",
  "S2-agy-full-cycle",
  "S7-codex-multi-agent-live",
  "S8-agy-multi-agent-and-delegation-live",
]);

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length
    ? process.argv[idx + 1]
    : undefined;
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function isStableTarget(target: string): boolean {
  if (target === "stable") return true;
  try {
    const parsed = new URL(target);
    return (
      (parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "::1") &&
      (parsed.port === "5001" || parsed.port === "")
    );
  } catch {
    return false;
  }
}

async function resolveToken(baseUrl: string): Promise<string | undefined> {
  const explicit = getArg("--token") ?? process.env.RUNWEAVE_ACCESS_TOKEN;
  if (explicit) return explicit;
  try {
    const store = new ConfigurationStore(resolveConfigurationContext());
    const cli = store.read().value.cli as
      | {
          activeProfile?: string;
          profiles?: Record<string, { baseUrl?: string; accessToken?: string }>;
        }
      | undefined;
    const profiles = cli?.profiles ?? {};
    const matched = Object.values(profiles).find(
      (p) => p?.baseUrl?.replace(/\/+$/, "") === baseUrl,
    );
    return matched?.accessToken;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const rawTarget = getArg("--target");
  if (!rawTarget) {
    console.error("Error: --target <isolated-dev-session-url> is required.");
    process.exit(2);
  }
  const baseUrl = rawTarget.replace(/\/+$/, "");
  if (isStableTarget(baseUrl) && !hasFlag("--allow-non-destructive-only")) {
    console.error(
      `Refusing to run destructive live evaluation against Stable (${baseUrl}). Start an isolated Dev Session via $toolkit:runweave-dev-session or pass --allow-non-destructive-only.`,
    );
    process.exit(2);
  }

  const mode = getArg("--mode") === "full" ? "full" : "quick";
  const maxCalls = Number(getArg("--max-calls") ?? (mode === "full" ? "24" : "6"));
  const model = getArg("--model");
  const scenarioListArg = getArg("--scenarios");
  const scenarios = scenarioListArg
    ? scenarioListArg.split(",").map((s) => s.trim()).filter(Boolean)
    : mode === "full"
      ? FULL_SCENARIOS
      : QUICK_SCENARIOS;

  const runId = `run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const outDir =
    getArg("--out-dir") ??
    path.join(os.homedir(), ".runweave", "evals", "terminal-state", "runs", runId);
  await mkdir(outDir, { recursive: true, mode: 0o700 });

  const token = await resolveToken(baseUrl);
  const instanceId = getArg("--instance");
  const restartCmd = getArg("--restart-cmd");
  const explicitCwd = getArg("--cwd");
  const defaultCwd =
    path.basename(process.cwd()) === "backend"
      ? path.resolve(process.cwd(), "..")
      : process.cwd();
  const projects = await apiRequest<Array<{ projectId: string; path: string | null }>>(
    baseUrl,
    token,
    "/api/terminal/project",
  );
  let project = projects[0];
  if (!project) {
    project = await apiRequest<{ projectId: string; path: string | null }>(
      baseUrl,
      token,
      "/api/terminal/project",
      {
        method: "POST",
        body: { name: path.basename(defaultCwd), path: defaultCwd },
      },
    );
  }

  let callsUsed = 0;
  const ctx: LiveEvalContext = {
    baseUrl,
    token,
    instanceId,
    restartCmd,
    refreshToken: () => resolveToken(baseUrl),
    projectId: project.projectId,
    worktreeCwd: explicitCwd || project.path || defaultCwd,
    model,
    outDir,
    remainingCalls: () => Math.max(0, maxCalls - callsUsed),
    consumeCall: () => {
      callsUsed += 1;
    },
  };

  const results: ScenarioTrialResult[] = [];
  const totalVeto = emptyVeto();

  for (const scenarioId of scenarios) {
    const trials = mode === "full" && PASS3_SCENARIOS.has(scenarioId) ? 3 : 1;
    for (let t = 1; t <= trials; t += 1) {
      let result = await runScenarioById(ctx, scenarioId, t);
      if (result.status === "inconclusive" && ctx.remainingCalls() > 0) {
        // Retry once on inconclusive (e.g. model did not spawn a subagent)
        const retry = await runScenarioById(ctx, scenarioId, t);
        if (retry.status === "inconclusive") {
          retry.detail = `PROMPT_DEGRADATION_WARNING (2x inconclusive): ${retry.detail}`;
        }
        result = retry;
      }
      results.push(result);
      totalVeto.stuckTerminalStateCount += result.veto.stuckTerminalStateCount;
      totalVeto.crossScopeContaminationCount += result.veto.crossScopeContaminationCount;
      totalVeto.identityLossCount += result.veto.identityLossCount;
      totalVeto.crossSurfaceDriftCount += result.veto.crossSurfaceDriftCount;
    }
  }

  const executedCount = results.filter(
    (r) => r.status === "pass" || r.status === "fail",
  ).length;
  const passCount = results.filter((r) => r.status === "pass").length;
  const failCount = results.filter((r) => r.status === "fail").length;
  const inconclusiveCount = results.filter(
    (r) => r.status === "inconclusive",
  ).length;
  const skippedCount = results.filter(
    (r) => r.status === "skipped_unavailable",
  ).length;

  const rate = (count: number): number | null =>
    executedCount > 0 ? Number(((count / executedCount) * 100).toFixed(2)) : null;

  const unmetPass3Scenarios: string[] = [];
  if (mode === "full") {
    for (const scenarioId of scenarios) {
      if (!PASS3_SCENARIOS.has(scenarioId)) continue;
      const scenarioPasses = results.filter(
        (r) => r.scenarioId === scenarioId && r.status === "pass",
      ).length;
      if (scenarioPasses < 3) {
        unmetPass3Scenarios.push(`${scenarioId}(${scenarioPasses}/3)`);
      }
    }
  }

  const summary = {
    runId,
    target: baseUrl,
    mode,
    callsUsed,
    maxCalls,
    completedAt: new Date().toISOString(),
    counts: {
      totalTrials: results.length,
      executedTrials: executedCount,
      passed: passCount,
      failed: failCount,
      inconclusive: inconclusiveCount,
      skippedUnavailable: skippedCount,
    },
    unmetPass3Scenarios,
    vetoRates: {
      stuck_terminal_state_rate: rate(totalVeto.stuckTerminalStateCount),
      cross_scope_contamination_rate: rate(totalVeto.crossScopeContaminationCount),
      identity_loss_rate: rate(totalVeto.identityLossCount),
      cross_surface_consistency_rate:
        executedCount > 0
          ? Number(
              (((executedCount - totalVeto.crossSurfaceDriftCount) / executedCount) * 100).toFixed(2),
            )
          : null,
    },
    vetoCounts: totalVeto,
    results,
  };

  await writeFile(
    path.join(outDir, "summary.json"),
    JSON.stringify(summary, null, 2) + "\n",
    { mode: 0o600 },
  );
  console.log(JSON.stringify(summary, null, 2));

  const vetoTripped =
    totalVeto.stuckTerminalStateCount > 0 ||
    totalVeto.crossScopeContaminationCount > 0 ||
    totalVeto.identityLossCount > 0 ||
    totalVeto.crossSurfaceDriftCount > 0;
  const requiredInconclusive = inconclusiveCount > 0;
  const zeroExecutedPass = passCount === 0;
  if (
    failCount > 0 ||
    vetoTripped ||
    requiredInconclusive ||
    unmetPass3Scenarios.length > 0 ||
    zeroExecutedPass
  ) {
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
