#!/usr/bin/env node
/**
 * Unified Core Performance Evaluation Runner (`pnpm perf:check`).
 *
 * Combines:
 * - Static dual-layer ratchet guard (`guard`)
 * - Isolated Backend core benchmark (`backend`)
 * - Isolated Frontend render & echo benchmark (`frontend`)
 *
 * Options:
 *   --suite=all|guard|backend|frontend   (default: all)
 *   --profile=local|ci                   (default: local)
 *   --base-ref=<ref>                     Base git ref for guard layer 2
 *   --out=<path>                         Save JSON report (default: artifacts/perf/latest.json)
 *   --compare=<baseline.json>            Compare metrics against a saved baseline report
 *   --enforce-budget                     Exit non-zero if any metric breaches budgets.json
 */
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runPerfGuard, validateDualLayerRatchet } from "./guard.mjs";
import { runBackendBench } from "./backend-bench.mjs";
import { runFrontendBench } from "./frontend-bench.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const BUDGETS_PATH = path.join(REPO_ROOT, "scripts/performance/budgets.json");
const GUARD_BASELINE_PATH = path.join(
  REPO_ROOT,
  "scripts/performance/guard-baseline.json",
);

function readFlag(name, fallback) {
  const prefix = `--${name}=`;
  const match = process.argv.slice(2).find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : fallback;
}

function getCommit() {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

function readGitBaseBaseline(baseRef) {
  if (!baseRef) return null;
  try {
    const raw = execFileSync(
      "git",
      ["show", `${baseRef}:scripts/performance/guard-baseline.json`],
      { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function validatePreconditions(results) {
  const errors = [];

  if (results.backend) {
    const pre = results.backend.preconditions ?? {};
    if (pre.hasTmux !== true) {
      errors.push("backend: tmux is required (hasTmux === false)");
    }
    if ((pre.shortInputSamples ?? 0) < 5) {
      errors.push(
        `backend: insufficient short input samples (${pre.shortInputSamples ?? 0} < 5)`,
      );
    }
    if ((pre.largeInputSamples ?? 0) < 3) {
      errors.push(
        `backend: insufficient 10KB input samples (${pre.largeInputSamples ?? 0} < 3)`,
      );
    }
    if ((pre.concurrentReconnectDistinctScreens ?? 0) < 6) {
      errors.push(
        `backend: concurrent reconnect must use 6 distinct screens (got ${pre.concurrentReconnectDistinctScreens ?? 0})`,
      );
    }
    if ((pre.concurrentReconnectSuccessCount ?? 0) < 6) {
      errors.push(
        `backend: concurrent reconnect missing success samples (${pre.concurrentReconnectSuccessCount ?? 0}/6)`,
      );
    }
    if ((pre.eventLoopLagSamples ?? 0) <= 0) {
      errors.push(
        `backend: eventLoopLag.count must be > 0 (got ${pre.eventLoopLagSamples ?? 0})`,
      );
    }
  }

  if (results.frontend) {
    const pre = results.frontend.preconditions ?? {};
    const expected = pre.expectedProbeSamples ?? 20;
    if ((pre.probeSamples ?? 0) !== expected) {
      errors.push(
        `frontend: incomplete 4-stage echo probe samples (${pre.probeSamples ?? 0} !== ${expected})`,
      );
    }
    if ((pre.hiddenObservedSurfaces ?? 0) < 3) {
      errors.push(
        `frontend: hiddenObservedSurfaces must be >= 3 (got ${pre.hiddenObservedSurfaces ?? 0})`,
      );
    }
    if (pre.longTaskObserverInstalled !== true) {
      errors.push("frontend: longTaskObserverInstalled must be true");
    }
  }

  return errors;
}

function evaluateBudgets(results, budgetsDoc, profile) {
  const profileBudgets = budgetsDoc.profiles?.[profile];
  if (!profileBudgets) {
    throw new Error(
      `Unknown budget profile "${profile}". Expected one of: ${Object.keys(budgetsDoc.profiles ?? {}).join(", ")}`,
    );
  }

  const breaches = [];
  const checks = [];

  for (const suiteName of ["backend", "frontend"]) {
    const suiteRes = results[suiteName];
    const suiteBudgets = profileBudgets[suiteName];
    if (!suiteRes || !suiteBudgets) continue;

    for (const [metric, rule] of Object.entries(suiteBudgets)) {
      const value = suiteRes.metrics?.[metric];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        const entry = {
          suite: suiteName,
          metric,
          value: null,
          limit: "finite number required",
          target: rule.target ?? null,
          passed: false,
          reason: "missing_metric",
        };
        checks.push(entry);
        breaches.push(entry);
        continue;
      }

      let passed = true;
      let limitDesc = "";
      let reason = null;

      if (rule.requirePositive && !(value > 0)) {
        passed = false;
        reason = "must_be_positive";
        limitDesc = `> 0 and <= ${rule.max ?? "∞"}`;
      } else if (
        rule.requirePositiveWhenTmux &&
        suiteRes.hasTmux &&
        !(value > 0)
      ) {
        passed = false;
        reason = "must_be_positive_with_tmux";
        limitDesc = `> 0 (tmux) and <= ${rule.max ?? "∞"}`;
      } else if (typeof rule.max === "number") {
        passed = value <= rule.max;
        limitDesc = `<= ${rule.max}`;
        if (!passed) reason = "exceeded_max";
      } else if (typeof rule.min === "number") {
        passed = value >= rule.min;
        limitDesc = `>= ${rule.min}`;
        if (!passed) reason = "below_min";
      }

      const entry = {
        suite: suiteName,
        metric,
        value,
        limit: limitDesc,
        target: rule.target ?? null,
        passed,
        ...(reason ? { reason } : {}),
      };
      checks.push(entry);
      if (!passed) breaches.push(entry);
    }
  }
  return { checks, breaches };
}

function printComparison(current, baseline) {
  console.log("\n=== Delta vs Baseline ===");
  for (const suite of ["backend", "frontend"]) {
    const now = current.results?.[suite]?.metrics;
    const prev = baseline.results?.[suite]?.metrics;
    if (!now || !prev) continue;
    console.log(`\n[${suite}]`);
    for (const key of Object.keys(now)) {
      const a = prev[key];
      const b = now[key];
      if (typeof a !== "number" || typeof b !== "number") continue;
      const diff = b - a;
      const pct = a !== 0 ? ((diff / a) * 100).toFixed(1) : "n/a";
      const sign = diff > 0 ? "+" : "";
      console.log(
        `  ${key.padEnd(36)} ${String(a).padStart(8)} -> ${String(b).padStart(8)}  (${sign}${diff.toFixed(2)}, ${sign}${pct}%)`,
      );
    }
  }
}

async function main() {
  const suite = readFlag("suite", "all");
  const profile = readFlag("profile", "local");
  const baseRef = readFlag("base-ref", process.env.PERF_GUARD_BASE_REF ?? "");
  const comparePath = readFlag("compare", "");
  const outPath = path.resolve(
    readFlag("out", path.join(REPO_ROOT, "artifacts/perf/latest.json")),
  );
  const enforceBudget = process.argv.includes("--enforce-budget");

  const runGuard = suite === "all" || suite === "guard";
  const runBackend = suite === "all" || suite === "backend";
  const runFrontend = suite === "all" || suite === "frontend";

  const report = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    commit: getCommit(),
    suite,
    profile,
    results: {},
    preconditionErrors: [],
    budgetChecks: [],
    breaches: [],
    guardErrors: [],
  };

  if (runGuard) {
    console.log("[perf:check] Running static dual-layer ratchet guard...");
    const { scannedFiles, findings, current } = await runPerfGuard();
    const workingBaseline = JSON.parse(
      await readFile(GUARD_BASELINE_PATH, "utf8"),
    );
    const baseBaseline = readGitBaseBaseline(baseRef || "origin/main");
    const errors = validateDualLayerRatchet(
      current,
      workingBaseline,
      baseBaseline,
    );
    report.results.guard = {
      ok: errors.length === 0,
      scannedFiles,
      trackedDebt: findings.length,
    };
    report.guardErrors = errors.map((e) => `[${e.layer}] ${e.message}`);
    console.log(
      `[perf:check] guard: ${errors.length === 0 ? "PASS" : "FAIL"} (${scannedFiles} files, ${findings.length} legacy debt, ${errors.length} error(s))`,
    );
  }

  if (runBackend) {
    console.log("[perf:check] Running isolated backend benchmark...");
    report.results.backend = await runBackendBench();
  }

  if (runFrontend) {
    console.log("[perf:check] Running isolated frontend benchmark...");
    report.results.frontend = await runFrontendBench();
  }

  report.preconditionErrors = validatePreconditions(report.results);
  const budgetsDoc = JSON.parse(await readFile(BUDGETS_PATH, "utf8"));
  const { checks, breaches } = evaluateBudgets(
    report.results,
    budgetsDoc,
    profile,
  );
  report.budgetChecks = checks;
  report.breaches = breaches;

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  console.log(`\n=== Core Performance Scorecard (profile=${profile}) ===`);
  for (const c of checks) {
    const icon = c.passed ? "PASS" : "FAIL";
    const targetStr = c.target !== null ? ` (target: ${c.target})` : "";
    console.log(
      `  [${icon}] ${c.suite}.${c.metric.padEnd(36)} = ${String(c.value).padStart(8)}  [budget ${c.limit}]${targetStr}`,
    );
  }

  if (comparePath) {
    const baselineReport = JSON.parse(
      await readFile(path.resolve(comparePath), "utf8"),
    );
    printComparison(report, baselineReport);
  }

  console.log(`\nReport saved to: ${path.relative(REPO_ROOT, outPath)}`);

  const failed =
    report.guardErrors.length > 0 ||
    report.preconditionErrors.length > 0 ||
    (enforceBudget && breaches.length > 0);
  if (failed) {
    if (report.guardErrors.length > 0) {
      console.error("\nStatic guard failures:");
      for (const e of report.guardErrors) console.error(`  - ${e}`);
    }
    if (report.preconditionErrors.length > 0) {
      console.error("\nBenchmark precondition failures:");
      for (const e of report.preconditionErrors) console.error(`  - ${e}`);
    }
    if (enforceBudget && breaches.length > 0) {
      console.error(`\nPerformance budget breaches (profile=${profile}):`);
      for (const b of breaches) {
        console.error(
          `  - ${b.suite}.${b.metric}: ${b.value} breached budget (${b.limit})`,
        );
      }
    }
    process.exit(1);
  }
}

await main();
