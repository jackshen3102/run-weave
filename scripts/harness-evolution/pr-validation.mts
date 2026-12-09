import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { EvalSuiteName } from "../../evals/core/types.ts";
import type { VerifiedIsolatedDevSessionTarget } from "../../evals/core/live-harness.ts";
import { command, git } from "./commands.mts";
import { issueGateCertificate } from "./gate-certificate.mts";
import { readCalibration, readRunEvidence } from "./run-evidence.mts";
import { liveHarness, manifest } from "./private-store.mts";
import { healthUrl, readHealth } from "./post-merge-verifier.mts";
import { staticGates, type GateEvidence } from "./diff-guard.mts";
import type { Lease } from "./lease.mts";
import type { EvolutionIncident } from "./incidents.mts";

export async function verifyDedicatedDevSession(
  url: string,
  options?: { expectedRepoHead?: string; requireCleanSource?: boolean; repoRoot?: string },
): Promise<VerifiedIsolatedDevSessionTarget> {
  return liveHarness.assertIsolatedDevSessionTarget(url, {
    repoRoot: options?.repoRoot ?? manifest.resolveRepoRoot(),
    expectedRepoHead: options?.expectedRepoHead,
    requireCleanSource: options?.requireCleanSource,
  });
}

async function verifyDevSessionCanary(origin: string, sha: string, sessionId: string) {
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(sessionId)) return false;
  try {
    const m = JSON.parse(
      await command(
        manifest.resolveRepoRoot(),
        "pnpm",
        ["--silent", "dev:status", "--session", sessionId, "--json"],
        { timeout: 30_000 },
      ),
    );
    return (
      m?.state === "ready" &&
      m?.devSessionId === sessionId &&
      m?.source?.revision === sha &&
      m?.source?.dirty === false &&
      m?.services?.backend?.ownership === "dedicated" &&
      String(m?.services?.backend?.url ?? "").replace(/\/$/, "") === origin
    );
  } catch {
    return false;
  }
}
export async function validateCanary(url: string, sha: string, instance?: string) {
  const endpoint = healthUrl(url, true),
    h = await readHealth(endpoint);
  if (
    h.kind !== "dev" ||
    h.instance === "stable" ||
    !h.instance ||
    (instance && h.instance !== instance) ||
    h.sourceRevision !== sha ||
    h.sourceDirty === true
  )
    throw new Error("Canary identity or candidate revision mismatch");
  if (!instance && h.sourceDirty !== false) {
    if (!(await verifyDevSessionCanary(endpoint.origin, sha, h.instance)))
      throw new Error("Canary identity or candidate revision mismatch");
  }
  return endpoint.origin;
}
export async function validateCandidate(
  work: string,
  row: EvolutionIncident,
  base: string,
  head: string,
  lease: Lease,
  options: { canaryUrl?: string; calibration?: string; maxCalls?: number },
) {
  const id = row.caseId!,
    suite = caseSuite(row);
  const baseline = readRunEvidence(row.beforeRunId!, suite, id, work),
    before = baseline.evidence;
  if (before.commit !== base || !before.reproducedFailure)
    throw new Error("Current main needs a reproduced baseline");
  const checks: GateEvidence["checks"] = [];
  for (const name of staticGates) {
    lease.check();
    await command(work, "pnpm", [name], { timeout: 900_000 });
    checks.push({ name, exitCode: 0, commit: head });
  }
  return await withCanary(work, row, head, lease, options.canaryUrl, async (origin) => {
    const deterministic = before.deterministic,
      budget = options.maxCalls ?? 30;
    if (!Number.isSafeInteger(budget) || budget < 1) throw new Error("Invalid eval call budget");
    const args = [
      "evals/tools/cli.mts",
      "run",
      "--suite",
      baseline.manifest.suite,
      "--case",
      baseline.manifest.caseIds.join(","),
      "--mode",
      "full",
      "--baseline",
      before.runId,
      "--target",
      origin,
      "--max-calls",
      String(deterministic ? 0 : budget),
      "--json",
    ];
    if (deterministic) args.push("--skip-judge");
    lease.check();
    const isolatedEvalEnv: NodeJS.ProcessEnv | undefined = origin
      ? (() => {
          const env: NodeJS.ProcessEnv = { ...process.env };
          delete env.RUNWEAVE_ACCESS_TOKEN;
          delete env.RUNWEAVE_CONFIG_FILE;
          delete env.RUNWEAVE_CONFIG_DIR;
          delete env.RUNWEAVE_INSTANCE;
          delete env.RUNWEAVE_BASE_URL;
          delete env.RUNWEAVE_BACKEND_PORT;
          return env;
        })()
      : undefined;
    const raw = JSON.parse(
      await command(work, path.join(manifest.resolveRepoRoot(), "backend/node_modules/.bin/tsx"), args, {
        timeout: 1_800_000,
        accepted: [1],
        env: isolatedEvalEnv,
      }),
    );
    const after = readRunEvidence(raw.runId, suite, id, work);
    if (
      after.manifest.target !== origin ||
      (!deterministic &&
        manifest
          .loadRunArtifacts(path.join(manifest.getRunsDir(), raw.runId))
          .trials.some(
            (t) =>
              t.executionKind === "live_terminal" &&
              t.liveEvidence?.backendBaseUrl?.replace(/\/$/, "") !== origin,
          ))
    )
      throw new Error("Run archive target mismatch");

    const certificate = issueGateCertificate({
      suite,
      caseId: id,
      baseCommit: base,
      candidateCommit: head,
      before,
      after: after.evidence,
      tier: deterministic ? "tier1_deterministic" : "tier2_live_calibrated",
      calibration: deterministic ? null : await selectCalibration(options.calibration, suite, after),
    });
    if ((await git(work, "rev-parse", "HEAD")) !== head || (await git(work, "status", "--porcelain")))
      throw new Error("Candidate changed during verification");
    return { certificate, checks };
  });
}

export async function withCanary<T>(
  work: string,
  row: EvolutionIncident,
  head: string,
  lease: Lease,
  url: string | undefined,
  run: (origin: string) => Promise<T>,
) {
  const session = "evolve-" + row.failureFingerprint.slice(0, 16) + "-" + head.slice(0, 8);
  let owned = false,
    endpoint = url;
  try {
    if (!endpoint) {
      lease.check();
      if (!existsSync(path.join(work, "packages", "runweave-cli", "dist", "index.js"))) {
        await command(work, "pnpm", ["--filter", "@runweave/cli", "build"], { timeout: 180_000 });
      }
      const m = JSON.parse(
        await command(
          work,
          "pnpm",
          [
            "--silent",
            "dev:session",
            "--profile",
            "fullstack",
            "--service",
            "backend=dedicated",
            "--session",
            session,
            "--json",
          ],
          { timeout: 900_000 },
        ),
      );
      if (
        m.state !== "ready" ||
        m.devSessionId !== session ||
        m.source?.root !== work ||
        m.source?.revision !== head ||
        m.source?.dirty !== false ||
        m.services?.backend?.ownership !== "dedicated" ||
        m.services.backend.ownerDevSessionId !== session
      )
        throw new Error("Unverified dedicated Dev Session");
      owned = true;
      endpoint = String(m.services.backend.url);
    }
    const origin = await validateCanary(endpoint, head, owned ? session : undefined);
    const canaryHealth = await readHealth(healthUrl(origin, true));
    const canaryInstanceId = canaryHealth.instance || (owned ? session : "");
    const canaryConfigRoot = canaryHealth.configRoot?.trim() ?? "";
    if (canaryInstanceId && canaryConfigRoot) {
      await liveHarness.ensureDevInstanceCliAuth({
        origin,
        instanceId: canaryInstanceId,
        configRoot: canaryConfigRoot,
      });
    }
    const result = await run(origin);
    await validateCanary(endpoint, head, owned ? session : undefined);
    return result;
  } finally {
    if (owned) {
      lease.check();
      await command(work, "pnpm", ["--silent", "dev:stop", "--session", session, "--json"], {
        timeout: 180_000,
      });
    }
  }
}

export async function currentBaseline(
  work: string,
  row: EvolutionIncident,
  base: string,
  lease: Lease,
  options: { maxCalls?: number },
) {
  const suite = caseSuite(row),
    caseId = row.caseId!;
  const previous = readRunEvidence(row.beforeRunId!, suite, caseId, work).evidence;
  if (previous.commit === base && previous.reproducedFailure && previous.status === "completed")
    return previous.runId;
  const run = async (origin?: string) => {
    const args = [
      "evals/tools/cli.mts",
      "run",
      "--suite",
      suite,
      "--case",
      caseId,
      "--mode",
      "full",
      "--max-calls",
      String(previous.deterministic ? 0 : (options.maxCalls ?? 30)),
      "--json",
    ];
    if (previous.deterministic) args.push("--skip-judge");
    else if (origin) args.push("--target", origin);
    else throw new Error("Missing isolated baseline target");
    const isolatedEvalEnv: NodeJS.ProcessEnv | undefined = origin
      ? (() => {
          const env: NodeJS.ProcessEnv = { ...process.env };
          delete env.RUNWEAVE_ACCESS_TOKEN;
          delete env.RUNWEAVE_CONFIG_FILE;
          delete env.RUNWEAVE_CONFIG_DIR;
          delete env.RUNWEAVE_INSTANCE;
          delete env.RUNWEAVE_BASE_URL;
          delete env.RUNWEAVE_BACKEND_PORT;
          return env;
        })()
      : undefined;
    const raw = JSON.parse(
      await command(work, path.join(manifest.resolveRepoRoot(), "backend/node_modules/.bin/tsx"), args, {
        timeout: 1_800_000,
        accepted: [1],
        env: isolatedEvalEnv,
      }),
    );
    const red = readRunEvidence(raw.runId, suite, caseId).evidence;
    if (
      red.commit !== base ||
      red.status !== "completed" ||
      !red.reproducedFailure ||
      red.integrityViolationsCount !== 0 ||
      red.caseTrialsTotal <= red.caseTrialsPassed
    )
      throw new Error("Current main did not reproduce the failure");
    return red.runId;
  };
  return previous.deterministic ? run() : withCanary(work, row, base, lease, undefined, run);
}

function caseSuite(row: EvolutionIncident): EvalSuiteName {
  const id = row.beforeRunId;
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/.test(id) || id.includes(".."))
    throw new Error("Invalid baseline run ID");
  const suites = new Set(
    manifest
      .loadRunArtifacts(path.join(manifest.getRunsDir(), id))
      .trials.filter((t) => t.caseId === row.caseId)
      .map((t) => t.suite),
  );
  if (suites.size !== 1) throw new Error("Ambiguous baseline case");
  return [...suites][0]!;
}
async function selectCalibration(
  name: string | undefined,
  suite: EvalSuiteName,
  run: ReturnType<typeof readRunEvidence>,
) {
  if (name) return readCalibration(name, suite, run);
  const dir = path.join(manifest.getEvalHomeDir(), "calibrations");
  const files = await readdir(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  for (const f of files
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()) {
    const c = readCalibration(f, suite, run);
    if (
      c.freshness === "fresh" &&
      c.passed &&
      c.sampleCount >= 30 &&
      c.cohenKappaVerdict >= 0.7 &&
      c.vetoBinary.fn === 0
    )
      return c;
  }
  return null;
}
