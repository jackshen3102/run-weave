import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EvalCase, EvalSuiteName } from "../../evals/core/types.ts";
import { command, git } from "./commands.mts";
import { classify, failureFingerprint, type EvolutionIncident } from "./incidents.mts";
import { reproduceOnMain, synthesizeCase, type ReplayInput } from "./case-synthesizer.mts";
import { EVAL_SUITES, assertPrivateDestination, manifest } from "./private-store.mts";
import { validateCanary, withCanary } from "./pr-validation.mts";
import { behaviorFailed, readRunEvidence } from "./run-evidence.mts";
import type { Lease } from "./lease.mts";
import { captureProductionReplay } from "./production-capture.mts";

export const preparationCounts = () => ({
  attempted: 0,
  synthesized: 0,
  reproduced: 0,
  dormant: 0,
  uncapturable: 0,
  needsCanary: 0,
});
type Options = {
  stateRoot: string;
  scheduledDb: string;
  supervisionDir: string;
  canaryUrl?: string;
  fingerprint?: string;
  maxPrepareCandidates?: number;
  maxCalls?: number;
};

function evalCapture(repo: string, suite: EvalSuiteName, runId: string, cases: EvalCase[]) {
  if (!/^[\w-][\w.-]{0,180}$/.test(runId) || runId.includes("..")) return;
  const dir = path.join(manifest.getRunsDir(), runId);
  if (!["manifest.json", "trials.jsonl", "summary.json"].every((name) => existsSync(path.join(dir, name))))
    return;
  const archive = manifest.loadRunArtifacts(dir);
  if (
    archive.manifest.runId !== runId ||
    archive.manifest.suite !== suite ||
    archive.summary?.overallPassed !== false ||
    !archive.manifest.hashes?.casesSha256 ||
    !archive.trials.every(
      (t) =>
        t && Array.isArray(t.postChecks) && Array.isArray(t.rubricResults) && Array.isArray(t.vetoViolations),
    )
  )
    return;
  const trial = archive.trials
    .slice()
    .reverse()
    .find((t) => t.runId === runId && t.suite === suite && behaviorFailed(t));
  if (!trial || readRunEvidence(runId, suite, trial.caseId, repo).evidence.status !== "completed") return;
  return cases.find((c) => c.id === trial.caseId);
}

function findCapture(
  repo: string,
  options: Options,
  row: EvolutionIncident,
  suite: EvalSuiteName,
  cases: EvalCase[],
) {
  const db = new DatabaseSync(path.join(options.stateRoot, "harness-facts/index.sqlite"), { readOnly: true });
  try {
    const facts = db.prepare(`SELECT id,body FROM facts WHERE source=? ORDER BY
      coalesce(json_extract(body,'$.at'),json_extract(body,'$.finishedAt'),json_extract(body,'$.createdAt'),json_extract(body,'$.scheduledFor')) DESC,id`);
    for (const fact of facts.iterate(row.failureClass)) {
      const b = JSON.parse(String(fact.body));
      const signal = classify(row.failureClass, b);
      if (
        !signal?.code ||
        failureFingerprint(signal.suite, signal.failureClass, signal.code, signal.targetKey) !==
          row.failureFingerprint
      )
        continue;
      let capture: ReplayInput | undefined;
      try {
        if (row.failureClass === "eval") {
          if (b.status === "completed" && fact.id === "runs/" + b.runId)
            capture = evalCapture(repo, suite, b.runId, cases);
        } else {
          capture = captureProductionReplay(row.failureClass, String(fact.id), b, options, cases);
        }
      } catch (error) {
        // Historical/partially retired captures may lack the native schema; try the next occurrence.
        if (
          !(
            error instanceof SyntaxError ||
            error instanceof TypeError ||
            (error as NodeJS.ErrnoException).code === "ENOENT"
          )
        )
          throw error;
      }
      if (capture) return capture;
    }
  } finally {
    db.close();
  }
}

export async function findMainCheckout(repo: string) {
  const sha = await git(repo, "rev-parse", "refs/heads/main");
  const listing = await git(repo, "worktree", "list", "--porcelain", "-z");
  const candidates = listing
    .split("\0\0")
    .filter((entry) => entry.split("\0").includes("HEAD " + sha))
    .map((entry) => entry.split("\0")[0]!.slice("worktree ".length));
  for (const cwd of new Set([repo, ...candidates])) {
    if (
      existsSync(cwd) &&
      (await git(cwd, "rev-parse", "HEAD")) === sha &&
      !(await git(cwd, "status", "--porcelain"))
    )
      return cwd;
  }
}

export async function cleanMain(repo: string, expected?: string) {
  const sha = await git(repo, "rev-parse", "refs/heads/main");
  if (
    (expected && expected !== sha) ||
    (await git(repo, "rev-parse", "HEAD")) !== sha ||
    (await git(repo, "status", "--porcelain"))
  )
    throw new Error("Use the clean main verifier checkout");
  return sha;
}

export async function baselineRun(
  repo: string,
  sha: string,
  item: EvalCase,
  options: { canaryUrl?: string; maxCalls?: number },
) {
  const snapshot = item.executionKind === "snapshot_replay";
  const origin = snapshot ? undefined : await validateCanary(options.canaryUrl!, sha);
  const budget = snapshot ? 0 : (options.maxCalls ?? 30);
  if (!snapshot && !(Number.isSafeInteger(budget) && budget > 0)) throw new Error("Invalid live call budget");
  assertPrivateDestination(manifest.getRunsDir());
  const args = [
    "evals/tools/cli.mts",
    "run",
    "--suite",
    item.suite,
    "--case",
    item.id,
    "--mode",
    "quick",
    "--max-calls",
    String(budget),
    "--json",
    ...(origin ? ["--target", origin] : ["--skip-judge"]),
  ];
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
    await command(repo, path.join(repo, "backend/node_modules/.bin/tsx"), args, {
      timeout: 1_800_000,
      accepted: [1],
      env: isolatedEvalEnv,
    }),
  );
  await cleanMain(repo, sha);
  const run = readRunEvidence(raw.runId, item.suite, item.id, repo);
  if (origin) {
    await validateCanary(origin, sha);
    const trials = manifest.loadRunArtifacts(path.join(manifest.getRunsDir(), raw.runId)).trials;
    if (
      run.manifest.target !== origin ||
      run.evidence.judgeSkipped ||
      !run.evidence.liveJudged ||
      trials.some(
        (t) =>
          t.executionKind === "live_terminal" &&
          t.liveEvidence?.backendBaseUrl?.replace(/\/$/, "") !== origin,
      )
    )
      throw new Error("Live baseline lacks isolated execution evidence");
  } else if (!run.evidence.deterministic) throw new Error("Baseline lacks zero-call replay evidence");
  return run.evidence;
}

export async function prepareCandidate(
  db: DatabaseSync,
  repo: string,
  lease: Lease,
  options: Options,
  verifier?: string,
) {
  const result = preparationCounts();
  const blocked: Record<string, number> = {};
  const limit = options.maxPrepareCandidates ?? 5;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid maxPrepareCandidates");
  // Retry least recently examined candidates first so missing private captures cannot starve the queue.
  db.exec(
    "CREATE TABLE IF NOT EXISTS candidatePreparation(fingerprint TEXT PRIMARY KEY, checkedAt INTEGER, reason TEXT)",
  );
  const rows = (options.fingerprint
    ? db
        .prepare(
          `SELECT i.* FROM incidents i LEFT JOIN candidatePreparation p ON p.fingerprint=i.failureFingerprint
        WHERE i.status IN ('detected','case_synthesized') AND i.failureFingerprint = ?
        ORDER BY coalesce(p.checkedAt,0), CASE WHEN i.failureClass='eval' AND i.suite IN (${EVAL_SUITES.map(() => "?").join(",")}) THEN 0 ELSE 1 END,
        occurrences DESC,lastSeenAt DESC,failureFingerprint LIMIT ?`,
        )
        .all(options.fingerprint, ...EVAL_SUITES, limit)
    : db
        .prepare(
          `SELECT i.* FROM incidents i LEFT JOIN candidatePreparation p ON p.fingerprint=i.failureFingerprint
        WHERE i.status IN ('detected','case_synthesized')
        ORDER BY coalesce(p.checkedAt,0), CASE WHEN i.failureClass='eval' AND i.suite IN (${EVAL_SUITES.map(() => "?").join(",")}) THEN 0 ELSE 1 END,
        occurrences DESC,lastSeenAt DESC,failureFingerprint LIMIT ?`,
        )
        .all(...EVAL_SUITES, limit)) as unknown as EvolutionIncident[];
  const record = db.prepare("INSERT OR REPLACE INTO candidatePreparation VALUES(?,?,?)");
  for (const row of rows) {
    lease.check();
    result.attempted++;
    const fp = row.failureFingerprint;
    const suite = EVAL_SUITES.find((s) => s === row.suite);
    const cases = suite ? manifest.loadMergedCases(repo, suite) : [];
    let item = cases.find((c) => c.id === row.caseId);
    if (suite && row.status === "detected") {
      const replay = item ?? findCapture(repo, options, row, suite, cases);
      if (replay) {
        item = synthesizeCase(db, fp, replay, "calibration", repo);
        result.synthesized++;
      }
    }
    if (!item) {
      record.run(fp, Date.now(), "missing_replay_capture");
      result.uncapturable++;
      continue;
    }
    if (!verifier) {
      record.run(fp, Date.now(), "requires_clean_main");
      blocked.requires_clean_main = (blocked.requires_clean_main ?? 0) + 1;
      continue;
    }
    const mainCommit = await cleanMain(verifier);
    let evidence;
    try {
      evidence =
        item.executionKind === "snapshot_replay"
          ? await baselineRun(verifier, mainCommit, item, options)
          : await withCanary(verifier, row, mainCommit, lease, options.canaryUrl, (origin) =>
              baselineRun(verifier, mainCommit, item!, { ...options, canaryUrl: origin }),
            );
    } catch {
      // A failed runner/identity check cannot establish a behavioral result.
      await cleanMain(verifier, mainCommit);
    }
    lease.check();
    if (
      !evidence ||
      evidence.status !== "completed" ||
      evidence.integrityViolationsCount ||
      (!evidence.reproducedFailure && evidence.caseTrialsPassed !== evidence.caseTrialsTotal)
    ) {
      record.run(fp, Date.now(), "baseline_inconclusive");
      blocked.baseline_inconclusive = (blocked.baseline_inconclusive ?? 0) + 1;
      continue;
    }
    const after = await reproduceOnMain(db, fp, item.suite, { mainCommit, run: async () => evidence });
    record.run(fp, Date.now(), after.status);
    if (after.status === "reproduced") {
      result.reproduced++;
      break;
    }
    result.dormant++;
  }
  return { counts: result, blocked };
}
