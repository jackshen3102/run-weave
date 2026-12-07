#!/usr/bin/env node
/**
 * Multi-iteration terminal frontend paint-probe benchmark runner (`pnpm perf:terminal`).
 *
 * Uses the standalone isolated Chromium runner (`frontend-bench.mjs`) so it does not
 * depend on tracked Playwright `*.spec.ts` files or fixed ports.
 */
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { runFrontendBench } from "./frontend-bench.mjs";
import { percentile } from "./harness.mjs";

const DEFAULT_ITERATIONS = 3;

function readOption(name, fallback) {
  const flag = `--${name}=`;
  const match = process.argv.slice(2).find((arg) => arg.startsWith(flag));
  return match ? match.slice(flag.length) : fallback;
}

function readPositiveIntOption(name, fallback) {
  const value = Number.parseInt(readOption(name, ""), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function summarize(values) {
  return {
    p50: Number(percentile(values, 0.5).toFixed(2)),
    p95: Number(percentile(values, 0.95).toFixed(2)),
    max: Number((values.length ? Math.max(...values) : 0).toFixed(2)),
  };
}

async function main() {
  const candidate = readOption(
    "candidate",
    process.env.TERMINAL_PERF_CANDIDATE ?? "baseline",
  );
  const iterations = readPositiveIntOption("iterations", DEFAULT_ITERATIONS);
  const rootDir = path.resolve(
    readOption(
      "artifact-dir",
      path.join(
        "artifacts",
        "terminal-perf",
        new Date().toISOString().replaceAll(":", "-"),
      ),
    ),
  );
  const commit =
    readOption("commit", process.env.TERMINAL_PERF_COMMIT ?? "") ||
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: process.cwd(),
      encoding: "utf8",
    }).trim();

  const candidateDir = path.join(rootDir, candidate);
  await mkdir(candidateDir, { recursive: true });

  const runs = [];
  for (let i = 1; i <= iterations; i += 1) {
    console.info(`[perf:terminal] ${candidate} iteration ${i}/${iterations}`);
    const result = await runFrontendBench();
    runs.push(result);
    await writeFile(
      path.join(candidateDir, `iteration-${i}.json`),
      `${JSON.stringify(result, null, 2)}\n`,
      "utf8",
    );
  }

  const summary = {
    candidate,
    commit,
    iterations,
    artifactDir: candidateDir,
    echoPaintP50AcrossRuns: summarize(runs.map((r) => r.metrics.echoPaintP50Ms)),
    echoPaintP95AcrossRuns: summarize(runs.map((r) => r.metrics.echoPaintP95Ms)),
    outputRenderDurationP95AcrossRuns: summarize(
      runs.map((r) => r.metrics.outputRenderDurationP95Ms),
    ),
    terminalOpenMsAcrossRuns: summarize(
      runs.map((r) => r.metrics.terminalOpenMs),
    ),
    longTaskCountAcrossRuns: summarize(runs.map((r) => r.metrics.longTaskCount)),
    hiddenSurfaceDomMutationsAcrossRuns: summarize(
      runs.map((r) => r.metrics.hiddenSurfaceDomMutations),
    ),
    jsHeapUsedMbAcrossRuns: summarize(runs.map((r) => r.metrics.jsHeapUsedMb)),
  };

  const summaryPath = path.join(candidateDir, "summary.json");
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.info("[perf:terminal] summary", summaryPath);
  console.info(JSON.stringify(summary, null, 2));
}

await main();
