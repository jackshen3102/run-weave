import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync, realpathSync, lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CodeReviewDetail } from "../../packages/shared/src/terminal/code-review.ts";
import { captureReviewSnapshot } from "../../backend/src/terminal/code-review/snapshot.ts";
import type { VerifiedIsolatedDevSessionTarget } from "../../evals/core/live-harness.ts";
import { liveHarness } from "./private-store.mts";
import { readIncident, transitionIncident, type EvolutionIncident } from "./incidents.mts";
import { transaction, type Lease } from "./lease.mts";
import { command, fullSha, git, openPrs, type OpenPr } from "./commands.mts";
import { proposeRepair } from "./repair-patch.mts";
import { guardDiff, inspectDiff, inspectIndex } from "./diff-guard.mts";
import { prepareDependencies } from "./worktree-dependencies.mts";
import { healthUrl, readHealth } from "./post-merge-verifier.mts";
import { currentBaseline, validateCandidate } from "./pr-validation.mts";

export interface RepairOptions {
  maxOpenPrs?: number;
  maxAttempts?: number;
  canaryUrl?: string;
  fingerprint?: string;
  reviewBackendUrl?: string;
  reviewTerminal?: string;
  calibration?: string;
  maxCalls?: number;
}
export function branchFor(row: EvolutionIncident) {
  if (!/^[0-9a-f]{64}$/.test(row.failureFingerprint) || !/^[-a-z0-9]+$/.test(row.suite))
    throw new Error("Invalid repair identity");
  return `auto-evolve/${row.suite}/${row.failureFingerprint.slice(0, 24)}`;
}
function limit(n: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 2) throw new Error("Limit must be 1 or 2");
  return n;
}
function safeReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "repair_error");
  return raw.replace(/(?:\/Users\/|\/home\/|\/private\/|\/tmp\/)[^\s"'`]+/g, "<path>").slice(0, 160);
}
export function repairFailed(
  db: DatabaseSync,
  row: EvolutionIncident,
  maxAttempts: number,
  lease: Lease,
  reason?: string,
) {
  limit(maxAttempts);
  lease.check();
  return transaction(db, () => {
    if (readIncident(db, row.failureFingerprint).status !== "fix_in_progress")
      throw new Error("Repair state changed");
    const p = db
      .prepare(
        "UPDATE incidentProgress SET attempts=attempts+1,phase='retry',reviewRequest=NULL,reviewId=NULL,reviewFingerprint=NULL,candidateCommit=NULL WHERE fingerprint=? RETURNING attempts",
      )
      .get(row.failureFingerprint);
    if (!p) throw new Error("Missing attempt");
    if (Number(p.attempts) >= maxAttempts) {
      transitionIncident(db, row.failureFingerprint, "fix_in_progress", "circuit_broken");
      return { status: "circuit_broken", ...(reason ? { reason } : {}) };
    }
    return { status: "retry_pending", ...(reason ? { reason } : {}) };
  });
}
export async function repairPath(repo: string, row: EvolutionIncident) {
  branchFor(row);
  const common = await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (path.basename(common) !== ".git") throw new Error("Expected a normal primary Git worktree");
  const parent = path.join(path.dirname(realpathSync(common)), ".worktree");
  if (existsSync(parent) && !lstatSync(parent).isDirectory()) throw new Error("Unsafe worktree parent");
  return path.join(parent, "auto-fix-" + row.failureFingerprint.slice(0, 24));
}
async function assertWork(work: string, repo: string, branch: string) {
  if (
    realpathSync(work) !== work ||
    (await git(work, "rev-parse", "--show-toplevel")) !== work ||
    realpathSync(await git(work, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
      realpathSync(await git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir")) ||
    (await git(work, "branch", "--show-current")) !== branch
  )
    throw new Error("Repair worktree ownership mismatch");
}
function isolatedRwEnv(verified: VerifiedIsolatedDevSessionTarget | null): NodeJS.ProcessEnv | undefined {
  if (!verified) return undefined;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.RUNWEAVE_BASE_URL;
  delete env.RUNWEAVE_CONFIG_FILE;
  delete env.RUNWEAVE_CONFIG_DIR;
  delete env.RUNWEAVE_INSTANCE;
  delete env.RUNWEAVE_ACCESS_TOKEN;
  delete env.RUNWEAVE_TERMINAL_SESSION_ID;
  delete env.RUNWEAVE_TERMINAL_PANEL_ID;
  delete env.TMUX_PANE;
  return env;
}

async function nativeReviewTerminal(
  repo: string,
  work: string,
  label: string,
  verifiedReviewTarget: VerifiedIsolatedDevSessionTarget | null,
) {
  const rwCmd = verifiedReviewTarget ? liveHarness.resolveRunweaveCliCommand(repo) : { bin: "rw", prefixArgs: [] };
  const rwArgs = verifiedReviewTarget ? liveHarness.buildIsolatedRwArgs(verifiedReviewTarget) : [];
  const env = isolatedRwEnv(verifiedReviewTarget);
  const project = JSON.parse(
    await command(
      work,
      rwCmd.bin,
      [...rwCmd.prefixArgs, "project", "ensure", "--name", label, "--path", work, ...rwArgs, "--json"],
      { env },
    ),
  );
  if (typeof project.projectId !== "string" || project.path !== work)
    throw new Error("Review project mismatch");
  const session = JSON.parse(
    await command(
      work,
      rwCmd.bin,
      [
        ...rwCmd.prefixArgs,
        "terminal",
        "create",
        "--project-id",
        project.projectId,
        "--cwd",
        work,
        "--command",
        "codex",
        ...rwArgs,
        "--json",
      ],
      { env },
    ),
  );
  if (typeof session.terminalSessionId !== "string") throw new Error("Missing review source terminal");
  return session.terminalSessionId as string;
}
interface Progress {
  attempts: number;
  phase: string | null;
  baseCommit: string;
  candidateCommit: string | null;
  reviewRequest: string | null;
  reviewId: string | null;
  reviewFingerprint: string | null;
}
export async function advanceRepair(
  db: DatabaseSync,
  repo: string,
  inventory: OpenPr[],
  lease: Lease,
  options: RepairOptions,
) {
  const max = limit(options.maxOpenPrs ?? 2),
    tries = limit(options.maxAttempts ?? 2);
  if (inventory.length >= max) return { status: "paused_wip_limit" };
  const row = (options.fingerprint
    ? db
        .prepare(
          `SELECT * FROM incidents WHERE status IN ('reproduced','fix_in_progress','active_regression') AND failureFingerprint = ?
        ORDER BY CASE status WHEN 'fix_in_progress' THEN 0 WHEN 'active_regression' THEN 1 ELSE 2 END,occurrences DESC,lastSeenAt DESC,failureFingerprint LIMIT 1`,
        )
        .get(options.fingerprint)
    : db
        .prepare(
          `SELECT * FROM incidents WHERE status IN ('reproduced','fix_in_progress','active_regression')
        ORDER BY CASE status WHEN 'fix_in_progress' THEN 0 WHEN 'active_regression' THEN 1 ELSE 2 END,occurrences DESC,lastSeenAt DESC,failureFingerprint LIMIT 1`,
        )
        .get()) as unknown as EvolutionIncident | undefined;
  if (!row) return { status: "no_candidate" };
  const verifiedReviewTarget = options.reviewBackendUrl
    ? await liveHarness.assertIsolatedDevSessionTarget(options.reviewBackendUrl, { repoRoot: repo })
    : null;
  if (verifiedReviewTarget) {
    await liveHarness.ensureDevInstanceCliAuth(verifiedReviewTarget);
  }
  const reviewRwCmd = verifiedReviewTarget ? liveHarness.resolveRunweaveCliCommand(repo) : { bin: "rw", prefixArgs: [] };
  const reviewRwArgs = verifiedReviewTarget ? liveHarness.buildIsolatedRwArgs(verifiedReviewTarget) : [];
  const reviewEnv = isolatedRwEnv(verifiedReviewTarget);
  const fp = row.failureFingerprint,
    branch = branchFor(row);
  if (
    !row.caseId ||
    !row.beforeRunId ||
    !/^incident-[a-f0-9]{24}$/.test(row.caseId) ||
    row.caseId !== "incident-" + fp.slice(0, 24)
  )
    throw new Error("Missing incident-bound reproduction");
  const duplicate = inventory.find((p) => p.headRefName === branch);
  const current = db.prepare("SELECT * FROM incidentProgress WHERE fingerprint=?").get(fp) as unknown as
    | Progress
    | undefined;
  if (duplicate) return { status: "existing_pr" };
  const work = await repairPath(repo, row);
  const base = await git(repo, "rev-parse", "refs/heads/main");
  if (
    !fullSha(base) ||
    (await git(repo, "rev-parse", "HEAD")) !== base ||
    (await git(repo, "status", "--porcelain"))
  )
    throw new Error("Use the clean main verifier checkout for pr_only");
  if ((await git(repo, "ls-remote", "--exit-code", "origin", "refs/heads/main")).split(/\s/)[0] !== base)
    throw new Error("Local main is not current");
  lease.check();
  if (row.status !== "fix_in_progress") {
    transaction(db, () => {
      transitionIncident(db, fp, row.status, "fix_in_progress");
      db.prepare(
        `INSERT INTO incidentProgress(fingerprint,attempts,phase,baseCommit) VALUES(?,0,'new',?) ON CONFLICT(fingerprint) DO UPDATE SET
        attempts=0,phase='new',baseCommit=excluded.baseCommit,candidateCommit=NULL,reviewId=NULL,reviewRequest=NULL,reviewFingerprint=NULL`,
      ).run(fp, base);
    });
  }
  const p = db.prepare("SELECT * FROM incidentProgress WHERE fingerprint=?").get(fp) as unknown as Progress;
  if (!p) throw new Error("Missing repair progress");
  const state = (phase: string) => {
    lease.check();
    db.prepare("UPDATE incidentProgress SET phase=? WHERE fingerprint=?").run(phase, fp);
  };
  if (p.baseCommit !== base) {
    state("retry");
    db.prepare(
      "UPDATE incidentProgress SET baseCommit=?,candidateCommit=NULL,reviewRequest=NULL,reviewId=NULL,reviewFingerprint=NULL WHERE fingerprint=?",
    ).run(base, fp);
    p.phase = "retry";
  }
  if (row.status === "active_regression" && current?.candidateCommit && existsSync(work)) {
    await assertWork(work, repo, branch);
    if ((await git(work, "rev-parse", "HEAD")) !== current.candidateCommit)
      throw new Error("Prior worktree revision drift");
    state("retry");
    p.phase = "retry";
  }
  if (p.phase === "retry") {
    const nonce = transaction(db, () => {
      lease.check();
      db.prepare(
        "INSERT INTO repairResources(fingerprint,archiveNonce) VALUES(?,?) ON CONFLICT(fingerprint) DO UPDATE SET archiveNonce=coalesce(archiveNonce,excluded.archiveNonce)",
      ).run(fp, randomUUID());
      return String(
        db.prepare("SELECT archiveNonce FROM repairResources WHERE fingerprint=?").get(fp)?.archiveNonce,
      );
    });
    const oldBranch = branch + "-attempt-" + nonce,
      archive = work + "-attempt-" + nonce;
    if (existsSync(work)) {
      const actual = await git(work, "branch", "--show-current");
      await assertWork(work, repo, actual === oldBranch ? oldBranch : branch);
      lease.check();
      if (actual !== oldBranch) await git(work, "branch", "-m", oldBranch);
      await git(repo, "worktree", "move", work, archive);
    }
    transaction(db, () => {
      state("creating");
      db.prepare("UPDATE repairResources SET archiveNonce=NULL WHERE fingerprint=?").run(fp);
    });
    p.phase = "creating";
  }
  if (p.phase === "new") {
    if (existsSync(work) || (await git(repo, "branch", "--list", branch)))
      return { status: "worktree_already_exists" };
    state("creating");
    p.phase = "creating";
  }
  if (p.phase === "creating") {
    lease.check();
    if (!existsSync(work)) await git(repo, "worktree", "add", "-b", branch, work, base);
    await assertWork(work, repo, branch);
    if ((await git(work, "rev-parse", "HEAD")) !== base) throw new Error("Worktree base mismatch");
    state("repairing");
    p.phase = "repairing";
  }
  await assertWork(work, repo, branch);
  if (p.phase === "repairing") {
    try {
      await prepareDependencies(repo, work);
      const beforeRunId = await currentBaseline(work, row, base, lease, options);
      lease.check();
      db.prepare(
        "UPDATE incidents SET beforeRunId=? WHERE failureFingerprint=? AND status='fix_in_progress'",
      ).run(beforeRunId, fp);
      row.beforeRunId = beforeRunId;
      lease.check();
      // A crashed worker can leave its already-applied index ready for the same review.
      if (!(await git(work, "diff", "--cached", "--name-only"))) await proposeRepair(work, row, lease);
      if ((await git(work, "rev-parse", "HEAD")) !== base || (await git(work, "diff", "--name-only")))
        throw new Error("Worker tree drift");
      const preReviewBlocked = await inspectIndex(work);
      if (preReviewBlocked.length)
        throw new Error("Candidate diff blocked before Review: " + preReviewBlocked.join(","));
    } catch (error) {
      return repairFailed(db, row, tries, lease, safeReason(error));
    }
    const request = randomUUID();
    db.prepare("UPDATE incidentProgress SET phase='request_review',reviewRequest=? WHERE fingerprint=?").run(
      request,
      fp,
    );
    p.phase = "request_review";
    p.reviewRequest = request;
  }
  if (p.phase === "request_review") {
    let terminal = db
      .prepare("SELECT sourceTerminal FROM repairResources WHERE fingerprint=? AND reviewRequest=?")
      .get(fp, p.reviewRequest!)?.sourceTerminal;
    if (typeof terminal !== "string") {
      terminal = options.reviewTerminal ?? (await nativeReviewTerminal(repo, work, branch, verifiedReviewTarget));
      lease.check();
      db.prepare(
        "INSERT INTO repairResources(fingerprint,reviewRequest,sourceTerminal) VALUES(?,?,?) ON CONFLICT(fingerprint) DO UPDATE SET reviewRequest=excluded.reviewRequest,sourceTerminal=excluded.sourceTerminal",
      ).run(fp, p.reviewRequest!, terminal);
    }
    lease.check();
    const result = JSON.parse(
      await command(
        work,
        reviewRwCmd.bin,
        [
          ...reviewRwCmd.prefixArgs,
          "terminal",
          "review",
          "start",
          terminal,
          "--request-id",
          p.reviewRequest!,
          ...reviewRwArgs,
          "--json",
        ],
        { env: reviewEnv },
      ),
    );
    if (typeof result.reviewId !== "string") throw new Error("Missing independent review ID");
    lease.check();
    db.prepare("UPDATE incidentProgress SET phase='review',reviewId=? WHERE fingerprint=?").run(
      result.reviewId,
      fp,
    );
    return { status: "awaiting_review", reviewId: result.reviewId };
  }
  const detail = JSON.parse(
    await command(
      repo,
      reviewRwCmd.bin,
      [...reviewRwCmd.prefixArgs, "terminal", "review", "show", p.reviewId!, ...reviewRwArgs, "--json"],
      { env: reviewEnv },
    ),
  ) as CodeReviewDetail;
  if (["preparing", "starting", "reviewing"].includes(detail.run.phase)) return { status: "awaiting_review" };
  const report = detail.report,
    snap = detail.snapshot;
  if (
    detail.run.phase !== "completed" ||
    !detail.run.reviewerTerminalId ||
    !report ||
    report.reviewId !== p.reviewId ||
    !report.coverageComplete ||
    !snap ||
    snap.rootPath !== work ||
    snap.head !== base ||
    snap.fingerprint !== report.fingerprint ||
    report.findings.some((f) => f.severity === "P0" || f.severity === "P1")
  )
    return repairFailed(db, row, tries, lease);
  if (p.phase === "review") {
    const frozen = await captureReviewSnapshot(detail.run.projectId, work);
    if (
      detail.run.stale ||
      frozen.fingerprint !== snap.fingerprint ||
      frozen.entries.some((e) => e.changeKind !== "staged" || e.omission)
    )
      return repairFailed(db, row, tries, lease);
    const tree = await git(work, "write-tree");
    lease.check();
    db.prepare(
      "UPDATE incidentProgress SET phase='committing',candidateCommit=?,reviewFingerprint=? WHERE fingerprint=?",
    ).run(tree, snap.fingerprint, fp);
    p.candidateCommit = tree;
    p.phase = "committing";
    p.reviewFingerprint = snap.fingerprint;
  }
  if (snap.fingerprint !== p.reviewFingerprint) throw new Error("Unbound review receipt");
  if (p.phase === "committing") {
    const tree = p.candidateCommit;
    if ((await git(work, "rev-parse", "HEAD")) === base) {
      if ((await git(work, "write-tree")) !== tree) throw new Error("Reviewed index changed");
      lease.check();
      await git(work, "commit", "-m", "Fix harness incident " + fp.slice(0, 24));
    }
    const committed = await git(work, "rev-parse", "HEAD");
    if (
      (await git(work, "rev-parse", "HEAD^{tree}")) !== tree ||
      (await git(work, "rev-parse", "HEAD^")) !== base
    )
      return repairFailed(db, row, tries, lease);
    lease.check();
    db.prepare("UPDATE incidentProgress SET phase='validate',candidateCommit=? WHERE fingerprint=?").run(
      committed,
      fp,
    );
    p.candidateCommit = committed;
  }
  const head = p.candidateCommit;
  if (!fullSha(head)) throw new Error("Invalid reviewed revision");
  if ((await git(work, "rev-parse", "HEAD")) !== head || (await git(work, "status", "--porcelain")))
    throw new Error("Candidate drift");
  let body: string;
  try {
    const diffBlocked = await inspectDiff(work, base, head);
    if (diffBlocked.length) throw new Error("Diff guard failed: " + diffBlocked.join(","));
    // Never reuse a baseline main-SHA canary URL for candidate validation; only keep an explicit
    // canary URL when its live /health sourceRevision already matches the candidate commit SHA.
    let candidateCanaryUrl: string | undefined;
    if (options.canaryUrl) {
      try {
        const h = await readHealth(healthUrl(options.canaryUrl, true));
        if (h.sourceRevision === head) candidateCanaryUrl = options.canaryUrl;
      } catch {
        candidateCanaryUrl = undefined;
      }
    }
    const { certificate, checks } = await validateCandidate(work, row, base, head, lease, {
      ...options,
      canaryUrl: candidateCanaryUrl,
    });
    const receipt = await guardDiff(work, base, head, {
      certificate,
      checks,
      review: { candidateCommit: head, reviewId: report.reviewId, complete: true, blocking: 0 },
    });
    if (!receipt.passed || certificate.caseId !== row.caseId || certificate.beforeRunId !== row.beforeRunId)
      throw new Error("Gate blocked");
    body = [
      "| Evidence | Value |",
      "|---|---|",
      ...Object.entries({
        failureFingerprint: fp,
        caseId: row.caseId,
        certificateId: certificate.certificateId,
        digestSha256: certificate.digestSha256,
        pathA: "passed (" + certificate.tier + ")",
      }).map(([k, v]) => "| " + k + " | " + v + " |"),
    ].join("\n");
  } catch (error) {
    return repairFailed(db, row, tries, lease, safeReason(error));
  }
  const latest = await openPrs(repo);
  if (latest.length >= max || latest.some((pr) => pr.headRefName === branch))
    return { status: "paused_wip_limit" };
  // Check for a branch PR even when its automation label was removed.
  const byBranch = JSON.parse(
    await command(repo, "gh", ["pr", "list", "--state", "open", "--head", branch, "--json", "number"]),
  );
  if (byBranch.length) return { status: "existing_pr" };
  if ((await git(repo, "ls-remote", "--exit-code", "origin", "refs/heads/main")).split(/\s/)[0] !== base)
    return { status: "baseline_changed" };
  const labels = await command(repo, "gh", [
    "api",
    "--paginate",
    "repos/{owner}/{repo}/labels",
    "--jq",
    '.[] | select(.name == "harness-auto") | .name',
  ]);
  lease.check();
  if (!labels.trim())
    await command(repo, "gh", [
      "label",
      "create",
      "harness-auto",
      "--description",
      "Harness-generated draft repair",
      "--color",
      "2467A6",
    ]);
  state("publishing");
  await git(work, "push", "origin", head + ":refs/heads/" + branch);
  lease.check();
  const dir = await mkdtemp(path.join(tmpdir(), "rw-draft-"));
  let url: string;
  try {
    const file = path.join(dir, "evidence.md");
    await writeFile(file, body, { mode: 0o600 });
    lease.check();
    if ((await openPrs(repo)).length >= max) return { status: "paused_wip_limit" };
    url = (
      await command(work, "gh", [
        "pr",
        "create",
        "--draft",
        "--label",
        "harness-auto",
        "--head",
        branch,
        "--base",
        "main",
        "--title",
        "Repair harness incident " + fp.slice(0, 24),
        "--body-file",
        file,
      ])
    ).trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  lease.check();
  transitionIncident(db, fp, "fix_in_progress", "pr_open", { prUrl: url });
  return { status: "pr_open", url };
}
