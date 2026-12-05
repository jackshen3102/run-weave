import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { CliError } from "../errors.js";
import { sanitizeIdSegment, type RunEvalSuiteName } from "./eval-store.js";

async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | null> {
  try { return JSON.parse(await readFile(filePath, "utf8")) as Record<string, unknown>; }
  catch { return null; }
}

function normalizeTerminalStateRunEntry(
  runId: string,
  runDir: string,
  summary: Record<string, unknown>,
): Record<string, unknown> {
  const counts = (summary.counts ?? null) as Record<string, unknown> | null;
  const failed = typeof counts?.failed === "number" ? counts.failed : 0;
  const inconclusive = typeof counts?.inconclusive === "number" ? counts.inconclusive : 0;
  const passed = typeof counts?.passed === "number" ? counts.passed : 0;
  const executed = typeof counts?.executedTrials === "number" ? counts.executedTrials : passed + failed;
  const unmetPass3 = Array.isArray(summary.unmetPass3Scenarios) ? summary.unmetPass3Scenarios : [];
  const vetoRates = (summary.vetoRates ?? null) as Record<string, unknown> | null;
  const vetoTriggered = Boolean(
    vetoRates &&
      ((typeof vetoRates.stuck_terminal_state_rate === "number" && vetoRates.stuck_terminal_state_rate > 0) ||
        (typeof vetoRates.cross_scope_contamination_rate === "number" && vetoRates.cross_scope_contamination_rate > 0) ||
        (typeof vetoRates.identity_loss_rate === "number" && vetoRates.identity_loss_rate > 0)),
  );
  const overallPassed = executed > 0 && failed === 0 && inconclusive === 0 && unmetPass3.length === 0 && !vetoTriggered;
  return {
    runId: (summary.runId ?? runId) as string,
    suite: "terminal-state",
    mode: (summary.mode ?? "unknown") as string,
    createdAt: (summary.completedAt ?? null) as string | null,
    overallPassed,
    vetoTriggered,
    counts,
    runDir,
  };
}

export async function listEvalRuns(evalHome: string, opts: { suite?: RunEvalSuiteName; limit?: number }): Promise<Array<Record<string, unknown>>> {
  const results: Array<Record<string, unknown>> = [];
  if (!opts.suite || opts.suite !== "terminal-state") {
    const dir = path.join(evalHome, "runs");
    let entries: string[] = [];
    try { entries = (await readdir(dir)).sort().reverse(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const name of entries) {
      const runDir = path.join(dir, name);
      const manifest = await readJsonOptional(path.join(runDir, "manifest.json"));
      const summary = await readJsonOptional(path.join(runDir, "summary.json"));
      if (!manifest && !summary) continue;
      const runSuite = (manifest?.suite ?? summary?.suite) as string | undefined;
      if (opts.suite && runSuite !== opts.suite && !(Array.isArray(manifest?.suitesIncluded) && manifest.suitesIncluded.includes(opts.suite))) continue;
      results.push({
        runId: (manifest?.runId ?? summary?.runId ?? name) as string,
        suite: runSuite ?? "unknown",
        mode: (manifest?.mode ?? summary?.mode ?? "unknown") as string,
        createdAt: (manifest?.createdAt ?? summary?.generatedAt ?? null) as string | null,
        overallPassed: typeof summary?.overallPassed === "boolean" ? summary.overallPassed : null,
        vetoTriggered: typeof summary?.vetoTriggered === "boolean" ? summary.vetoTriggered : null,
        counts: summary?.counts ?? null,
        runDir,
      });
    }
  }
  if (!opts.suite || opts.suite === "terminal-state") {
    const tsDir = path.join(evalHome, "terminal-state", "runs");
    let tsEntries: string[] = [];
    try { tsEntries = (await readdir(tsDir)).sort().reverse(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    for (const name of tsEntries) {
      const runDir = path.join(tsDir, name);
      const summary = await readJsonOptional(path.join(runDir, "summary.json"));
      if (!summary) continue;
      results.push(normalizeTerminalStateRunEntry(name, runDir, summary));
    }
  }
  results.sort((a, b) => String(b.createdAt ?? b.runId ?? "").localeCompare(String(a.createdAt ?? a.runId ?? "")));
  return opts.limit ? results.slice(0, opts.limit) : results;
}

export async function showEvalRun(evalHome: string, runId: string): Promise<Record<string, unknown>> {
  sanitizeIdSegment(runId);
  const candidates = [
    path.join(evalHome, "runs", runId),
    path.join(evalHome, "terminal-state", "runs", runId),
  ];
  for (const runDir of candidates) {
    const manifest = await readJsonOptional(path.join(runDir, "manifest.json"));
    const summary = await readJsonOptional(path.join(runDir, "summary.json"));
    if (manifest || summary) {
      return { runId, runDir, manifest, summary };
    }
  }
  throw new CliError(`Eval run "${runId}" not found under ${path.join(evalHome, "runs")} or ${path.join(evalHome, "terminal-state", "runs")}`, 2);
}
