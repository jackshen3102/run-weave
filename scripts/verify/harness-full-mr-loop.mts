import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readHarnessFacts } from "../../backend/src/daily-overview/harness-facts-reader.ts";
import { classify, failureFingerprint } from "../harness-evolution/incidents.mts";
import { cycle } from "../harness-evolution/orchestrator.mts";
import { manifest, openIncidentDb } from "../harness-evolution/private-store.mts";
import { prepareDependencies } from "../harness-evolution/worktree-dependencies.mts";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function startHealthServer(
  kind: "dev" | "stable",
  instanceId: string,
  revision: () => string,
) {
  const server = createServer((req, res) => {
    if (req.url !== "/health") {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        status: "ok",
        service: "runweave-backend",
        sourceRevision: revision(),
        sourceDirty: false,
        environment: { kind, instanceId },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/health`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const root = realpathSync(await mkdtemp(path.join(tmpdir(), "rw-harness-full-mr-")));
const source = manifest.resolveRepoRoot();
const previousHome = process.env.RUNWEAVE_EVAL_HOME;
const previousPath = process.env.PATH;

let stableServer: Awaited<ReturnType<typeof startHealthServer>> | undefined;
let canaryServer: Awaited<ReturnType<typeof startHealthServer>> | undefined;

try {
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "verifier");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const common = git(source, "rev-parse", "--path-format=absolute", "--git-common-dir");
  writeFileSync(path.join(origin, "objects/info/alternates"), `${path.join(common, "objects")}\n`);

  const head = git(source, "rev-parse", "HEAD");
  const targetFile = "backend/src/task-contract/scheduled-verification.ts";
  const original = readFileSync(path.join(source, targetFile), "utf8");
  const regression = original.replace(
    "let outcome = params.parsed.outcome;",
    'let outcome = params.prompt.includes("重复校验逻辑") && params.parsed.outcome === "succeeded" ? "failed" as const : params.parsed.outcome;',
  );
  assert.notEqual(regression, original);

  // Overlay all current working-tree modifications & untracked files onto HEAD so staticGates
  // (including root pnpm lint / configuration:check) validate the exact current working tree.
  const chunks: Buffer[] = [
    Buffer.from(
      [
        "commit refs/heads/main",
        "committer Fixture <fixture@example.invalid> 1700000000 +0000",
        "data 10",
        "regression",
        `from ${head}`,
        "",
      ].join("\n"),
    ),
  ];
  const porcelain = execFileSync("git", ["status", "--porcelain=v1", "-uall", "-z"], {
    cwd: source,
    encoding: "utf8",
  }).split("\0");
  for (let i = 0; i < porcelain.length; i++) {
    const entry = porcelain[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (status.includes("R") || status.includes("C")) i++;
    if (!rel || rel === targetFile || rel.startsWith(".worktree/") || rel.startsWith("artifacts/")) continue;
    const abs = path.join(source, rel);
    if (!existsSync(abs)) {
      chunks.push(Buffer.from(`D ${rel}\n`));
      continue;
    }
    const st = statSync(abs);
    if (!st.isFile()) continue;
    const mode = st.mode & 0o111 ? "100755" : "100644";
    const body = readFileSync(abs);
    chunks.push(Buffer.from(`M ${mode} inline ${rel}\ndata ${body.length}\n`));
    chunks.push(body);
    chunks.push(Buffer.from("\n"));
  }
  const regressionBuf = Buffer.from(regression, "utf8");
  chunks.push(Buffer.from(`M 100644 inline ${targetFile}\ndata ${regressionBuf.length}\n`));
  chunks.push(regressionBuf);
  chunks.push(Buffer.from("\ndone\n"));
  execFileSync("git", ["fast-import", "--quiet"], { cwd: origin, input: Buffer.concat(chunks) });
  git(root, "clone", "-q", "--shared", origin, repo);
  git(repo, "config", "user.name", "Harness Verify");
  git(repo, "config", "user.email", "harness@example.invalid");
  await prepareDependencies(source, repo);

  const baseSha = git(repo, "rev-parse", "refs/heads/main");
  const fixPatch = execFileSync(
    "git",
    ["diff", "--no-index", "--src-prefix=a/", "--dst-prefix=b/", "/dev/null", "/dev/null"],
    { encoding: "utf8" },
  );
  void fixPatch;
  // Build exact unified diff restoring original scheduled-verification.ts from regression
  const diffDir = path.join(root, "diff-tmp");
  mkdirSync(path.join(diffDir, "a", path.dirname(targetFile)), { recursive: true });
  mkdirSync(path.join(diffDir, "b", path.dirname(targetFile)), { recursive: true });
  writeFileSync(path.join(diffDir, "a", targetFile), regression);
  writeFileSync(path.join(diffDir, "b", targetFile), original);
  const patchRun = spawnSync("git", ["diff", "--no-index", "--no-prefix", `a/${targetFile}`, `b/${targetFile}`], {
    cwd: diffDir,
    encoding: "utf8",
  });
  assert.equal(patchRun.status, 1);
  assert.ok(patchRun.stdout.startsWith(`diff --git a/${targetFile} b/${targetFile}`), patchRun.stdout.slice(0, 200));
  const repairPatchPath = path.join(root, "repair.patch");
  writeFileSync(repairPatchPath, patchRun.stdout);

  let stableRevision = baseSha;
  let candidateWorkDir = "";
  const prStateFile = path.join(root, "gh-pr-state.json");
  const prBodyCapture = path.join(root, "pr-body.md");
  writeFileSync(prStateFile, JSON.stringify({ state: "NONE", url: null, branch: null, mergeCommit: null }));

  stableServer = await startHealthServer("stable", "stable", () => stableRevision);
  canaryServer = await startHealthServer("dev", "canary-loop", () =>
    candidateWorkDir && existsSync(candidateWorkDir) ? git(candidateWorkDir, "rev-parse", "HEAD") : baseSha,
  );

  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const tsxBin = path.join(source, "backend/node_modules/.bin/tsx");
  const snapshotHelper = path.join(source, "backend/src/terminal/code-review/snapshot.ts");

  // Local codex shim returning the exact surgical product fix patch
  const codexShim = path.join(bin, "codex");
  writeFileSync(
    codexShim,
    `#!${process.execPath}
const fs = require("node:fs");
const idx = process.argv.indexOf("--output-last-message");
const out = process.argv[idx + 1];
const patch = fs.readFileSync(${JSON.stringify(repairPatchPath)}, "utf8");
fs.writeFileSync(out, JSON.stringify({ patch }));
`,
  );
  chmodSync(codexShim, 0o700);

  // Local rw shim backed by real captureReviewSnapshot
  const rwShim = path.join(bin, "rw");
  const reviewStateFile = path.join(root, "rw-review-state.json");
  writeFileSync(
    rwShim,
    `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "project" && args[1] === "ensure") {
  const pathIdx = args.indexOf("--path");
  console.log(JSON.stringify({ projectId: "proj-loop", path: args[pathIdx + 1] }));
  process.exit(0);
}
if (args[0] === "terminal" && args[1] === "create") {
  console.log(JSON.stringify({ terminalSessionId: "term-loop-src" }));
  process.exit(0);
}
if (args[0] === "terminal" && args[1] === "review" && args[2] === "start") {
  const cwd = process.cwd();
  const reviewId = "rev-loop-001";
  const snapJson = execFileSync(${JSON.stringify(tsxBin)}, [
    "-e",
    \`import { captureReviewSnapshot } from ${JSON.stringify(snapshotHelper)}; (async () => { console.log(JSON.stringify(await captureReviewSnapshot("proj-loop", \${JSON.stringify(cwd)}))); })();\`
  ], { cwd: ${JSON.stringify(source)}, encoding: "utf8" });
  const snap = JSON.parse(snapJson.trim());
  fs.writeFileSync(${JSON.stringify(reviewStateFile)}, JSON.stringify({ reviewId, snap }));
  console.log(JSON.stringify({ reviewId, resultDelivery: "source_conversation" }));
  process.exit(0);
}
if (args[0] === "terminal" && args[1] === "review" && args[2] === "show") {
  const saved = JSON.parse(fs.readFileSync(${JSON.stringify(reviewStateFile)}, "utf8"));
  console.log(JSON.stringify({
    run: { reviewId: saved.reviewId, projectId: "proj-loop", phase: "completed", reviewerTerminalId: "term-reviewer", stale: false },
    snapshot: saved.snap,
    report: { reviewId: saved.reviewId, fingerprint: saved.snap.fingerprint, coverageComplete: true, findings: [] },
  }));
  process.exit(0);
}
process.exit(78);
`,
  );
  chmodSync(rwShim, 0o700);

  // Local gh shim backed by real origin.git branch checks + state persistence
  const ghShim = path.join(bin, "gh");
  writeFileSync(
    ghShim,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const statePath = ${JSON.stringify(prStateFile)};
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (args[0] === "pr" && args[1] === "list") {
  if (state.state === "OPEN") {
    console.log(JSON.stringify([{ number: 9001, headRefName: state.branch, url: state.url, isDraft: true }]));
  } else {
    console.log("[]");
  }
  process.exit(0);
}
if (args[0] === "api") {
  console.log("harness-auto");
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  const head = args[args.indexOf("--head") + 1];
  const bodyFile = args[args.indexOf("--body-file") + 1];
  fs.writeFileSync(${JSON.stringify(prBodyCapture)}, fs.readFileSync(bodyFile, "utf8"));
  const url = "https://github.com/runweave/verify-loop/pull/9001";
  fs.writeFileSync(statePath, JSON.stringify({ state: "OPEN", url, branch: head, mergeCommit: null }));
  console.log(url);
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify({
    state: state.state,
    mergedAt: state.state === "MERGED" ? new Date().toISOString() : null,
    mergeCommit: state.mergeCommit ? { oid: state.mergeCommit } : null,
    closedAt: state.state === "CLOSED" ? new Date().toISOString() : null,
  }));
  process.exit(0);
}
process.exit(79);
`,
  );
  chmodSync(ghShim, 0o700);

  process.env.RUNWEAVE_EVAL_HOME = path.join(root, "archives");
  process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;

  const sources = {
    stateRoot: root,
    scheduledDb: path.join(root, "schedule.sqlite"),
    supervisionDir: path.join(root, "supervision"),
  };

  // 1. Produce 2 real failing eval runs against the regressed main checkout
  for (let i = 0; i < 2; i++) {
    const run = spawnSync(
      tsxBin,
      [
        "evals/tools/cli.mts",
        "run",
        "--case",
        "TS-SCH-01",
        "--suite",
        "task-supervision",
        "--mode",
        "quick",
        "--skip-judge",
        "--max-calls",
        "0",
        "--json",
      ],
      { cwd: repo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    assert.equal(run.status, 1, run.stderr);
  }
  await refreshHarnessFacts(sources);

  const factsDb = new DatabaseSync(path.join(root, "harness-facts/index.sqlite"), { readOnly: true });
  let fp: string;
  try {
    const row = factsDb
      .prepare("SELECT body FROM facts WHERE source='eval' AND json_extract(body,'$.overallPassed')=0 LIMIT 1")
      .get() as { body: string };
    const sig = classify("eval", JSON.parse(row.body))!;
    fp = failureFingerprint(sig.suite, sig.failureClass, sig.code!, sig.targetKey);
  } finally {
    factsDb.close();
  }
  candidateWorkDir = path.join(repo, ".worktree", `auto-fix-${fp.slice(0, 24)}`);

  // 2. Cycle 1 (pr_only): harvest -> prepareCandidate -> worktree -> stageRepairPatch -> review start
  const step1 = await cycle({
    ...sources,
    mode: "pr_only",
    repo,
    health: stableServer.url,
    canaryUrl: canaryServer.url,
  });
  assert.equal(step1.status, "awaiting_review", JSON.stringify(step1));

  // 3. Cycle 2 (pr_only): review passed -> commit -> REAL 5 staticGates + REAL Pass^3 Green + REAL git push + Draft PR
  const step2 = await cycle({
    ...sources,
    mode: "pr_only",
    repo,
    health: stableServer.url,
    canaryUrl: canaryServer.url,
  });
  assert.equal(step2.status, "pr_open", JSON.stringify(step2));

  // Verify real pushed branch in bare origin.git
  const branch = `auto-evolve/task-supervision/${fp.slice(0, 24)}`;
  const pushedSha = git(origin, "rev-parse", `refs/heads/${branch}`);
  assert.notEqual(pushedSha, baseSha);
  const prBody = readFileSync(prBodyCapture, "utf8");
  assert.ok(prBody.includes(fp) && prBody.includes("certificateId") && prBody.includes("digestSha256"));
  assert.equal(/\/Users\/|\/home\//.test(prBody), false);

  // Verify DailyOverview projection surfaces the pending MR card
  const projection = await readHarnessFacts(
    { harnessIndexPath: path.join(root, "harness-facts/index.sqlite") },
    Date.now(),
    168,
  );
  assert.ok(
    projection.anomalies?.items.some((it) => it.kind === "evolution_mr_pending" && it.prUrl?.endsWith("/pull/9001")),
  );

  // 4. Simulate human merge to main in origin.git -> observe syncs pr_open -> merged
  git(repo, "merge", "--ff-only", pushedSha);
  git(repo, "push", "origin", "main");
  const mergedSha = git(origin, "rev-parse", "refs/heads/main");
  writeFileSync(
    prStateFile,
    JSON.stringify({
      state: "MERGED",
      url: "https://github.com/runweave/verify-loop/pull/9001",
      branch,
      mergeCommit: mergedSha,
    }),
  );
  const step3 = await cycle({ ...sources, mode: "observe", repo, health: stableServer.url });
  assert.equal(step3.prs?.merged, 1);

  // 5. Deploy merged revision to Stable /health -> observing; verify snapshot/--skip-judge cannot bypass post-deploy live verification
  stableRevision = mergedSha;
  const step4 = await cycle({ ...sources, mode: "observe", repo, health: stableServer.url });
  assert.equal(step4.deployment?.observing, 1, JSON.stringify(step4));
  await new Promise((resolve) => setTimeout(resolve, 25));
  const replayPostDeploy = spawnSync(
    tsxBin,
    [
      "evals/tools/cli.mts",
      "run",
      "--case",
      "TS-SCH-01",
      "--suite",
      "task-supervision",
      "--mode",
      "quick",
      "--skip-judge",
      "--max-calls",
      "0",
      "--json",
    ],
    { cwd: repo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(replayPostDeploy.status, 0, replayPostDeploy.stderr);
  const step5 = await cycle({ ...sources, mode: "observe", repo, health: stableServer.url });
  assert.equal(step5.deployment?.observing, 1, JSON.stringify(step5));
  assert.equal(step5.deployment?.verified, 0, JSON.stringify(step5));
  const incidentDb = openIncidentDb(root);
  try {
    const row = incidentDb.prepare("SELECT status, targetKey FROM incidents WHERE failureFingerprint=?").get(fp) as {
      status: string;
      targetKey: string;
    };
    assert.equal(row.status, "merged");
  } finally {
    incidentDb.close();
  }

  console.log(
    `PASS full closed loop: real eval Red -> harvest -> synthesize -> clean-main Red -> isolated .worktree commit -> 5 real staticGates + real Pass^3 Green + EvalGateCertificate -> real git push (${branch}) -> Draft PR (pr_open) -> DailyOverview MR card -> human merge -> merged -> Stable /health observing (skip-judge anti-bypass verified)`,
  );
} finally {
  if (previousHome === undefined) delete process.env.RUNWEAVE_EVAL_HOME;
  else process.env.RUNWEAVE_EVAL_HOME = previousHome;
  process.env.PATH = previousPath;
  await stableServer?.close();
  await canaryServer?.close();
  await rm(root, { recursive: true, force: true });
}
