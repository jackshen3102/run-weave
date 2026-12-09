import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { createRequire } from "node:module";
import type { EvalSuiteName } from "../../evals/core/types.ts";

const require = createRequire(import.meta.url);
const { getEvalHomeDir, loadMergedExemplarsAndRubrics, resolveRepoRoot, sha256Json } =
  require("../../evals/core/manifest.ts") as typeof import("../../evals/core/manifest.ts");
const { EVAL_SUITES } = require("../../evals/core/types.ts") as typeof import("../../evals/core/types.ts");

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function timestampFromName(name: string) {
  const parts = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z-/.exec(name);
  return parts ? `${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}:${parts[6]}.000Z` : null;
}

async function optionalJson(file: string) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function fileIdentity(file: string) {
  try {
    const s = await stat(file, { bigint: true });
    return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
  } catch (error) {
    if (isMissing(error)) return "-";
    throw error;
  }
}

async function trialFacts(file: string, expected: number, runId: string, suite: string | null) {
  let skipped = false;
  let valid = true;
  let allLive = true;
  const failedChecks = new Set<string>();
  let count = 0;
  const stream = createReadStream(file);
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let trial;
      try {
        trial = JSON.parse(line);
      } catch (error) {
        if (error instanceof SyntaxError) return { valid: false, skipped, live: false };
        throw error;
      }
      if (!trial || typeof trial !== "object") {
        valid = false;
        continue;
      }
      if (trial.runId !== runId || (suite !== "all" && trial.suite !== suite)) valid = false;
      if (trial.metadata?.integrityViolation || trial.metadata?.integrityViolations?.length) valid = false;
      if (trial.judgeSkipped === true) skipped = true;
      const liveTrial =
        (trial.executionKind === "live_terminal" &&
          trial.liveEvidence?.harnessOrigin === "core-live-harness" &&
          trial.liveEvidence.observedFactCount > 0) ||
        (trial.executionKind === "live_service" &&
          Array.isArray(trial.postChecks) &&
          trial.postChecks.length > 0);
      allLive &&= liveTrial;
      if (trial.passed === false && typeof trial.caseId === "string") {
        const checks = Array.isArray(trial.postChecks)
          ? trial.postChecks
              .filter((c: { passed?: boolean }) => c?.passed === false)
              .map((c: { kind?: string }) => c.kind)
          : [];
        const rules = Array.isArray(trial.vetoViolations)
          ? trial.vetoViolations.map((v: { rule?: string }) => v?.rule)
          : [];
        failedChecks.add(
          sha256Json([
            trial.suite,
            trial.caseId,
            [...new Set([...checks, ...rules].filter((v) => typeof v === "string"))].sort(),
          ]),
        );
      }
      count++;
    }
    return {
      valid: valid && count === expected,
      skipped,
      live: allLive && count > 0,
      failureRuleKey: failedChecks.size ? sha256Json([...failedChecks].sort()) : null,
    };
  } catch (error) {
    if (isMissing(error)) return { valid: expected === 0, skipped, live: false };
    throw error;
  } finally {
    stream.destroy();
  }
}

const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v: unknown) => (typeof v === "string" && v.length <= 160 ? v : null);
const bool = (v: unknown) => (typeof v === "boolean" ? v : null);

async function activeWriter(dir: string, pid: unknown, graceMs: number) {
  if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
      throw error;
    }
  }
  const times = await Promise.all(
    ["manifest.json", "trials.jsonl"].map(async (name) => {
      try {
        return (await stat(path.join(dir, name))).mtimeMs;
      } catch (error) {
        if (isMissing(error)) return 0;
        throw error;
      }
    }),
  );
  return Date.now() - (Math.max(...times) || (await stat(dir)).mtimeMs) < graceMs;
}

async function readRun(dir: string, id: string, standalone: boolean, graceMs: number) {
  const base = {
    runId: id,
    suite: standalone ? "terminal-state" : null,
    createdAt: timestampFromName(id) ?? (await stat(dir)).birthtime.toISOString(),
  };
  try {
    const manifest = await optionalJson(path.join(dir, "manifest.json"));
    const summary = await optionalJson(path.join(dir, "summary.json"));
    const suite = text(manifest?.suite) ?? base.suite;
    const terminal = suite === "terminal-state";
    const info = {
      ...base,
      suite,
      mode: text(manifest?.mode ?? summary?.mode),
      stableTarget:
        manifest?.target === "stable" ||
        /^http:\/\/(?:localhost|127\.0\.0\.1):5001\/?$/.test(manifest?.target ?? ""),
      evalTargetKey: sha256Json([
        manifest?.target ?? null,
        Array.isArray(manifest?.caseIds)
          ? manifest.caseIds.filter((v: unknown) => typeof v === "string").sort()
          : null,
      ]),
      repoHead: text(manifest?.repoHead ?? manifest?.gitCommit),
      skipJudge: bool(manifest?.skipJudge) ?? (terminal || !manifest ? null : false),
      suitesIncluded: Array.isArray(manifest?.suitesIncluded)
        ? manifest.suitesIncluded.filter(
            (s: EvalSuiteName) => EVAL_SUITES.includes(s) || String(s) === "terminal-state",
          )
        : null,
      createdAt: text(manifest?.createdAt ?? summary?.completedAt) ?? base.createdAt,
    };
    if (!summary)
      return {
        ...info,
        status: (await activeWriter(dir, manifest?.runnerPid, graceMs)) ? "running" : "abandoned_incomplete",
      };
    const counts = summary.counts ?? {};
    const trials = number(counts.totalTrials);
    const vetoes = summary.vetoCounts;
    const terminalVeto =
      vetoes && typeof vetoes === "object"
        ? [
            "stuckTerminalStateCount",
            "crossScopeContaminationCount",
            "identityLossCount",
            "crossSurfaceDriftCount",
          ].reduce((sum, k) => sum + (number(vetoes[k]) ?? 0), 0)
        : null;
    const overallPassed =
      bool(summary.overallPassed) ??
      (standalone && number(counts.passed) !== null
        ? counts.passed > 0 &&
          counts.failed === 0 &&
          counts.inconclusive === 0 &&
          terminalVeto === 0 &&
          summary.unmetPass3Scenarios?.length === 0
        : null);
    const trial =
      !terminal && trials !== null
        ? await trialFacts(path.join(dir, "trials.jsonl"), trials, id, suite)
        : null;
    if (trial?.skipped) info.skipJudge = true;
    const valid =
      summary.runId === id &&
      (standalone || (manifest?.runId === id && summary.suite === suite)) &&
      overallPassed !== null &&
      (terminal || trial?.valid);
    const live =
      terminal && manifest && counts.executedTrials != null
        ? await optionalJson(path.join(dir, "live-summary.json"))
        : summary;
    const durations = Array.isArray(live?.results)
      ? live.results
          .map((r: { durationMs?: number }) => number(r.durationMs))
          .filter((n: number | null) => n !== null)
          .sort((a: number, b: number) => a - b)
      : [];
    const percentile = (p: number) => durations[Math.ceil(durations.length * p) - 1] ?? null;
    return {
      ...info,
      status: valid ? "completed" : "integrity_failed",
      overallPassed,
      failureRuleKey: trial?.failureRuleKey ?? null,
      liveExecutionObserved:
        valid === true &&
        (trial?.live === true ||
          (terminal &&
            info.mode !== "replay" &&
            Number(counts.executedTrials) > 0 &&
            Array.isArray(live?.results) &&
            live.results.length > 0)),
      total: trials ?? number(counts.totalCases),
      passed: number(counts.passedTrials ?? counts.passedCases ?? counts.passed),
      passAt1: number(summary.goal?.overallPassAt1),
      vetoTriggered: bool(summary.vetoTriggered) ?? (terminalVeto === null ? null : terminalVeto > 0),
      vetoCount:
        number(summary.guardrails?.vetoCount) ?? terminalVeto ?? (summary.vetoTriggered === false ? 0 : null),
      latencyP50Ms: number(summary.guardrails?.latencyMs?.p50) ?? percentile(0.5),
      latencyP95Ms: number(summary.guardrails?.latencyMs?.p95) ?? percentile(0.95),
    };
  } catch (error) {
    if (error instanceof SyntaxError) return { ...base, status: "integrity_failed" };
    throw error;
  }
}

export async function collectEvalFacts(
  sink: {
    unchanged(source: string, id: string, signature: string): boolean;
    put(source: string, id: string, body: object, signature?: string): void;
  },
  graceMs = 15 * 60_000,
) {
  const home = getEvalHomeDir();
  for (const standalone of [false, true]) {
    const root = standalone ? path.join(home, "terminal-state", "runs") : path.join(home, "runs");
    for (const entry of await entries(root)) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      const id = standalone ? `terminal-state/runs/${entry.name}` : `runs/${entry.name}`;
      const signatures = () =>
        Promise.all(
          ["manifest.json", "summary.json", "trials.jsonl", "live-summary.json"].map((name) =>
            fileIdentity(path.join(dir, name)),
          ),
        ).then((parts) => "v5|" + parts.join("|"));
      const signature = await signatures();
      if (sink.unchanged("eval", id, signature)) continue;
      const body = await readRun(dir, entry.name, standalone, graceMs);
      if (signature !== (await signatures()))
        throw new Error(`Eval run changed during refresh: ${id}; retry`);
      sink.put("eval", id, body, body.status === "running" ? "" : signature);
    }
  }
  const hashes = new Map<EvalSuiteName, { rubrics: string; exemplars: string }>();
  const root = path.join(home, "calibrations");
  for (const file of await entries(root)) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const report = await optionalJson(path.join(root, file.name));
    if (!report) continue;
    const suite = report.suite;
    if (!hashes.has(suite) && EVAL_SUITES.includes(suite)) {
      const current = loadMergedExemplarsAndRubrics(resolveRepoRoot(), suite);
      hashes.set(suite, { rubrics: sha256Json(current.rubrics), exemplars: sha256Json(current.exemplars) });
    }
    const current = hashes.get(suite);
    const rubricsSha256 = text(report.rubricsSha256),
      exemplarsSha256 = text(report.exemplarsSha256);
    const freshness =
      !current || !rubricsSha256 || !exemplarsSha256
        ? "unknown"
        : rubricsSha256 === current.rubrics && exemplarsSha256 === current.exemplars
          ? "fresh"
          : "stale";
    sink.put("calibration", file.name, {
      suite: text(suite),
      schemaVersion: number(report.schemaVersion),
      createdAt: text(report.createdAt) ?? timestampFromName(file.name),
      repoHead: text(report.repoHead),
      judgeProvider: text(report.judgeProvider),
      judgeModel: text(report.judgeModel),
      rubricsSha256,
      exemplarsSha256,
      calibrationSource: text(report.calibrationSource) ?? "exemplar_logo",
      freshness,
      cohenKappaVerdict: number(report.cohenKappaVerdict),
      weightedKappaScore: number(report.weightedKappaScore),
      sampleCount: number(report.sampleCount),
      uniqueSourceCount: number(report.uniqueSourceCount),
      passed: bool(report.passed),
    });
  }
}
