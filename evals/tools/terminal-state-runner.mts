import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as manifestNs from "../core/manifest.ts";
import * as typesNs from "../core/types.ts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (
    rec.default &&
    typeof rec.default === "object" &&
    Object.keys(rec).every((k) => k === "default" || k === "module.exports")
  ) {
    return rec.default as T;
  }
  return mod;
}

const {
  atomicWritePrivateFile,
  createExclusiveRunDir,
  EvalValidationError,
  getGitRepoInfo,
  resolveRepoRoot,
} = unwrapNs(manifestNs);
const { EVAL_EXIT_CODES } = unwrapNs(typesNs);

function strFlag(flags: Map<string, string | boolean>, key: string): string | undefined {
  const val = flags.get(key);
  return typeof val === "string" ? val : undefined;
}

function boolFlag(flags: Map<string, string | boolean>, key: string): boolean {
  const val = flags.get(key);
  return val === true || val === "true";
}

function extractTrailingJson(stdout: string): Record<string, unknown> | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(stdout.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function runPnpmCommand(
  repoRoot: string,
  args: string[],
  inheritOutput: boolean,
): { exitCode: number; stdout: string; stderr: string } {
  const res = spawnSync("pnpm", args, {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    stdio: inheritOutput ? "inherit" : "pipe",
  });
  return {
    exitCode: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export async function runTerminalStateSuite(
  flags: Map<string, string | boolean>,
): Promise<number> {
  const modeArg = strFlag(flags, "mode") ?? "replay";
  if (!["replay", "quick", "full"].includes(modeArg)) {
    throw new EvalValidationError(
      `--suite terminal-state supports --mode replay|quick|full (got "${modeArg}")`,
    );
  }

  const jsonOut = boolFlag(flags, "json");
  const holdoutPath = strFlag(flags, "holdout");
  const skipIos = boolFlag(flags, "skip-ios");
  const target = strFlag(flags, "target");
  const instance = strFlag(flags, "instance");

  if (modeArg !== "replay") {
    if (!target && !instance) {
      throw new EvalValidationError(
        `--suite terminal-state --mode ${modeArg} requires an isolated Dev Session via --target <url> or --instance <name> (never Stable 5001).`,
      );
    }
    if (
      target === "stable" ||
      (target && /^https?:\/\/[^/]+:5001(?:\/|$)/i.test(target))
    ) {
      throw new EvalValidationError(
        `Refusing to run terminal-state live eval against Stable backend (${target}). Start an isolated Dev Session first.`,
      );
    }
  }

  const repoRoot = resolveRepoRoot();
  const gitInfo = getGitRepoInfo(repoRoot);
  const { runId, runDir } = createExclusiveRunDir(
    "terminal-state" as unknown as "all",
    repoRoot,
  );
  const createdAt = new Date().toISOString();

  if (modeArg === "replay") {
    const tsArgs = ["terminal:verify-state", "--", "--require-zero-expected-fail"];
    if (holdoutPath) tsArgs.push("--holdout", holdoutPath);
    const tsRun = runPnpmCommand(repoRoot, tsArgs, false);
    const tsSummary = extractTrailingJson(tsRun.stdout);

    let iosRun: { exitCode: number; stdout: string; stderr: string } | null = null;
    let iosSummary: Record<string, unknown> | null = null;
    if (process.platform === "darwin" && !skipIos) {
      const iosArgs = ["terminal:verify-state:ios"];
      if (holdoutPath) iosArgs.push("--", "--holdout", holdoutPath);
      iosRun = runPnpmCommand(repoRoot, iosArgs, false);
      iosSummary = extractTrailingJson(iosRun.stdout);
    }

    const tsPassed = tsRun.exitCode === 0;
    const iosPassed = iosRun === null ? true : iosRun.exitCode === 0;
    const overallPassed = tsPassed && iosPassed;
    const totalCases = Number(tsSummary?.totalCases ?? 0);
    const unexpectedFailures = Number(tsSummary?.unexpectedFailures ?? 0);
    const unexpectedPasses = Number(tsSummary?.unexpectedPasses ?? 0);
    const failedCases = unexpectedFailures + unexpectedPasses;
    const counts = {
      totalCases,
      passedCases: Math.max(0, totalCases - failedCases),
      failedCases,
      totalTransitions: Number(tsSummary?.totalTransitions ?? 0),
      backendCorrectnessRate: tsSummary?.backend_correctness_rate ?? null,
      webConsistencyRate: tsSummary?.web_consistency_rate ?? null,
      iosClientCases: iosSummary ? Number(iosSummary.totalClientCases ?? 0) : null,
      iosConsistencyRate: iosSummary?.ios_consistency_rate ?? null,
    };

    const manifest = {
      runId,
      suite: "terminal-state",
      suitesIncluded: ["terminal-state"],
      mode: "replay",
      target: "local-replay",
      createdAt,
      gitCommit: gitInfo.commit,
      gitDirty: gitInfo.dirty,
      ...(holdoutPath ? { holdoutPath } : {}),
    };
    const summary = {
      runId,
      suite: "terminal-state",
      mode: "replay",
      generatedAt: new Date().toISOString(),
      overallPassed,
      vetoTriggered: false,
      counts,
      tsReplay: {
        exitCode: tsRun.exitCode,
        summary: tsSummary,
        ...(tsRun.exitCode !== 0 && tsRun.stderr.trim() ? { stderr: tsRun.stderr.trim() } : {}),
      },
      iosReplay: iosRun
        ? {
            exitCode: iosRun.exitCode,
            summary: iosSummary,
            ...(iosRun.exitCode !== 0 && iosRun.stderr.trim() ? { stderr: iosRun.stderr.trim() } : {}),
          }
        : { skipped: true, reason: skipIos ? "--skip-ios" : `platform=${process.platform}` },
    };

    atomicWritePrivateFile(
      path.join(runDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { repoRoot },
    );
    atomicWritePrivateFile(
      path.join(runDir, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      { repoRoot },
    );

    if (jsonOut) {
      process.stdout.write(`${JSON.stringify({ runId, runDir, overallPassed, counts, summary }, null, 2)}\n`);
    } else {
      console.log(
        `[eval:run] suite=terminal-state mode=replay runId=${runId} passed=${overallPassed}`,
      );
      console.log(
        `  TS cases=${counts.passedCases}/${counts.totalCases} (backend=${String(counts.backendCorrectnessRate)}%, web=${String(counts.webConsistencyRate)}%)` +
          (iosSummary
            ? ` | iOS=${String(iosSummary.passedCases)}/${String(iosSummary.totalClientCases)} (${String(iosSummary.ios_consistency_rate)}%)`
            : ""),
      );
      console.log(`  Artifacts: ${runDir}`);
      if (!tsPassed && tsRun.stderr.trim()) console.error(tsRun.stderr.trim());
      if (iosRun && !iosPassed && iosRun.stderr.trim()) console.error(iosRun.stderr.trim());
    }

    return overallPassed ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
  }

  // Live modes (quick | full): delegate to eval-state-live.mts with strict target isolation.
  const maxCalls = strFlag(flags, "max-calls");
  const scenarios = strFlag(flags, "scenarios");
  const restartCmd = strFlag(flags, "restart-cmd");
  const cwd = strFlag(flags, "cwd");

  const liveArgs = [
    "terminal:eval-state-live",
    "--",
    "--mode",
    modeArg,
    "--out-dir",
    runDir,
  ];
  if (target) liveArgs.push("--target", target);
  if (instance) liveArgs.push("--instance", instance);
  if (maxCalls) liveArgs.push("--max-calls", maxCalls);
  if (scenarios) liveArgs.push("--scenarios", scenarios);
  if (restartCmd) liveArgs.push("--restart-cmd", restartCmd);
  if (cwd) liveArgs.push("--cwd", cwd);

  const liveRun = runPnpmCommand(repoRoot, liveArgs, !jsonOut);
  const liveSummaryPath = path.join(runDir, "summary.json");
  let liveSummary: Record<string, unknown> | null = null;
  if (fs.existsSync(liveSummaryPath)) {
    try {
      liveSummary = JSON.parse(fs.readFileSync(liveSummaryPath, "utf8")) as Record<string, unknown>;
      atomicWritePrivateFile(
        path.join(runDir, "live-summary.json"),
        `${JSON.stringify(liveSummary, null, 2)}\n`,
        { repoRoot },
      );
    } catch {
      liveSummary = null;
    }
  }

  const vetoCounts = (liveSummary?.vetoCounts ?? {}) as Record<string, unknown>;
  const vetoTriggered =
    Number(vetoCounts.stuckTerminalStateCount ?? 0) > 0 ||
    Number(vetoCounts.crossScopeContaminationCount ?? 0) > 0 ||
    Number(vetoCounts.identityLossCount ?? 0) > 0 ||
    Number(vetoCounts.crossSurfaceDriftCount ?? 0) > 0;
  const overallPassed = liveRun.exitCode === 0 && !vetoTriggered && liveSummary !== null;

  const manifest = {
    runId,
    suite: "terminal-state",
    suitesIncluded: ["terminal-state"],
    mode: modeArg,
    target: (liveSummary?.target as string | undefined) ?? target ?? instance ?? "unspecified",
    createdAt,
    gitCommit: gitInfo.commit,
    gitDirty: gitInfo.dirty,
  };
  const summary = {
    runId,
    suite: "terminal-state",
    mode: modeArg,
    generatedAt: new Date().toISOString(),
    overallPassed,
    vetoTriggered,
    counts: liveSummary?.counts ?? null,
    vetoRates: liveSummary?.vetoRates ?? null,
    vetoCounts: liveSummary?.vetoCounts ?? null,
    unmetPass3Scenarios: liveSummary?.unmetPass3Scenarios ?? [],
    exitCode: liveRun.exitCode,
    ...(liveRun.exitCode !== 0 && liveRun.stderr.trim() ? { error: liveRun.stderr.trim() } : {}),
  };

  atomicWritePrivateFile(
    path.join(runDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { repoRoot },
  );
  atomicWritePrivateFile(
    path.join(runDir, "summary.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    { repoRoot },
  );

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify({ runId, runDir, overallPassed, vetoTriggered, summary }, null, 2)}\n`);
  }

  return overallPassed ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
}
