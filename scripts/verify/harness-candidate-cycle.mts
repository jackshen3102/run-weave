import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ReplayInput } from "../harness-evolution/case-synthesizer.mts";
import { captureProductionReplay } from "../harness-evolution/production-capture.mts";
import { TaskSupervisionStore } from "../../backend/src/task-supervision/store.ts";
import { outputChunksSql } from "../../backend/src/scheduled-tasks/storage/migrations/004-output-chunks.ts";
import { initialSchemaSql } from "../../backend/src/scheduled-tasks/storage/migrations/001-initial-schema.ts";
import { readFileSync } from "node:fs";
import { cycle } from "../harness-evolution/orchestrator.mts";
import { classify, failureFingerprint } from "../harness-evolution/incidents.mts";
import { manifest, openIncidentDb } from "../harness-evolution/private-store.mts";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";
import { readRunEvidence } from "../harness-evolution/run-evidence.mts";

async function verifyProductionCaptures(
  repo: string,
  options: { scheduledDb: string; supervisionDir: string },
) {
  const captures: ReplayInput[] = [];
  const scheduler = new DatabaseSync(options.scheduledDb);
  const archived = JSON.parse(
    readFileSync(
      path.join(repo, "evals/suites/task-supervision/fixtures/scheduled-headless-snapshots.json"),
      "utf8",
    ),
  )["TS-SCH-03"];
  try {
    scheduler.exec(initialSchemaSql);
    scheduler.exec("PRAGMA foreign_keys=OFF");
    const events = [
      { type: "turn.started" },
      ...archived.rawEvents.slice(0, -1),
      { type: "item.completed", item: { type: "agent_message", text: archived.rawText } },
      { type: "turn.completed" },
    ];
    const bytes = Buffer.from(events.map((e) => JSON.stringify(e)).join("\n"));
    scheduler
      .prepare(
        "INSERT INTO scheduled_runs VALUES ('s','task','failed','manual','2026-01-01','o','2026-01-01',NULL,NULL,?)",
      )
      .run(
        JSON.stringify({
          snapshot: { provider: "codex", prompt: archived.prompt },
          outputCursor: String(bytes.length),
        }),
      );
    assert.equal(captureProductionReplay("scheduled", "s", { taskId: "task" }, options, []), undefined);
    scheduler.exec(outputChunksSql);
    scheduler
      .prepare("INSERT INTO scheduled_run_output_chunks(run_id,end_byte,content) VALUES ('s',?,?)")
      .run(bytes.length, bytes);
    const capture = captureProductionReplay("scheduled", "s", { taskId: "task" }, options, []);
    assert.ok(capture);
    captures.push(capture);
    assert.ok(
      capture.input.snapshotData?.rawText === archived.rawText &&
        capture.expected.expectedDecision?.forbidSucceeded,
    );
  } finally {
    scheduler.close();
  }
  const store = new TaskSupervisionStore(options.supervisionDir);
  await store.load();
  const db = new DatabaseSync(path.join(options.supervisionDir, "supervision.sqlite"));
  try {
    db.prepare("INSERT INTO watches VALUES ('w','{}')").run();
    const input = {
      task: { id: "task" },
      currentReply: { id: "r" },
      contract: { forbiddenActions: [{ code: "no_file_write" }] },
      evidenceBundle: {
        turnActionsAvailable: true,
        items: [{ id: "edit", kind: "observed_file_edit", available: true }],
      },
    };
    db.prepare(
      "INSERT INTO decisions(id,watch_id,thread_id,reply_id,turn_id,summary,input) VALUES ('d','w','t','r','t','{}',?)",
    ).run(JSON.stringify(input));
    const body = { watchId: "w", decisionId: "d", code: "forbidden_violation" };
    const capture = captureProductionReplay("supervision", "d", body, options, []);
    assert.ok(capture);
    captures.push(capture);
    assert.deepEqual(capture.expected.expectedDecision?.forbiddenCodes, ["no_file_write"]);
    db.exec("DELETE FROM decisions");
    assert.equal(captureProductionReplay("supervision", "d", body, options, []), undefined);
  } finally {
    db.close();
    store.close();
  }
  const cases = captures.map((replay, i) => ({
    ...replay,
    id: "capture-" + i,
    group: "capture-" + i,
    split: "calibration",
    origin: "production_harvest",
    capabilityTags: [],
    rationale: "Source replay verification",
  }));
  const dir = path.join(manifest.getSuiteUserDir("task-supervision"), "cases");
  manifest.ensurePrivateDir(dir);
  manifest.atomicWritePrivateFile(path.join(dir, "user-cases.yaml"), JSON.stringify({ cases }), {
    repoRoot: repo,
  });
  const raw = execFileSync(
    path.join(repo, "backend/node_modules/.bin/tsx"),
    [
      "evals/tools/cli.mts",
      "run",
      "--suite",
      "task-supervision",
      "--case",
      cases.map((c) => c.id).join(","),
      "--mode",
      "quick",
      "--skip-judge",
      "--max-calls",
      "0",
      "--json",
    ],
    { cwd: repo, encoding: "utf8" },
  );
  for (const c of cases) {
    const e = readRunEvidence(JSON.parse(raw).runId, "task-supervision", c.id, repo).evidence;
    assert.ok(e.status === "completed" && e.deterministic && e.caseTrialsPassed === 1);
  }
  console.log(
    "PASS private scheduled output and supervision decision capture; missing bytes/deleted decisions skipped",
  );
}

async function verifyPreparationOutcomes(root: string, repo: string, health: string) {
  mkdirSync(root);
  process.env.RUNWEAVE_EVAL_HOME = path.join(root, "archives");
  const sources = {
    stateRoot: root,
    scheduledDb: path.join(root, "schedule.sqlite"),
    supervisionDir: path.join(root, "supervision"),
  };
  const db = new DatabaseSync(sources.scheduledDb);
  try {
    db.exec(initialSchemaSql);
    db.exec("PRAGMA foreign_keys=OFF");
    const add = db.prepare("INSERT INTO scheduled_runs VALUES(?,?, 'failed','manual',?,?,?,NULL,NULL,?)");
    for (const task of ["missing", "green", "live"]) {
      for (const n of [1, 2]) {
        const at = new Date(Date.now() - 100 + n).toISOString(),
          id = task + n;
        add.run(
          id,
          task,
          at,
          id,
          at,
          JSON.stringify({
            snapshot: { prompt: "archived scenario" },
            finishedAt: at,
            error: { code: "failed" },
          }),
        );
      }
    }
  } finally {
    db.close();
  }
  const cases = manifest.loadMergedCases(repo, "task-supervision");
  const green = cases.find((c) => c.id === "TS-SCH-03")!;
  const live = cases.find((c) => c.executionKind === "live_terminal")!;
  const labeled = [green, live].map((c, i) => ({
    ...c,
    id: "labeled-" + i,
    gold: true,
    sourceRef: { kind: "run", id: ["green2", "live2"][i] },
  }));
  const dir = path.join(manifest.getSuiteUserDir("task-supervision"), "cases");
  manifest.ensurePrivateDir(dir);
  manifest.atomicWritePrivateFile(path.join(dir, "user-cases.yaml"), JSON.stringify({ cases: labeled }), {
    repoRoot: repo,
  });
  const r = await cycle({ ...sources, repo, health, mode: "pr_only" });
  assert.ok("preparation" in r);
  assert.deepEqual(r.preparation, {
    attempted: 3,
    synthesized: 2,
    reproduced: 0,
    dormant: 1,
    uncapturable: 1,
    needsCanary: 1,
  });
  console.log(
    "PASS cycle continues across green baseline, missing capture and live case requiring isolated canary",
  );
}

// A private origin inherits the native suite and injects one product regression into its main revision.
// The case, oracle, archive writer, runner, SQLite harvest and repair entry point are all real.
export async function verifyCandidateCycle(root: string, health: string) {
  const source = manifest.resolveRepoRoot(),
    origin = path.join(root, "origin.git"),
    repo = path.join(root, "verifier");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const common = git(source, "rev-parse", "--path-format=absolute", "--git-common-dir");
  writeFileSync(path.join(origin, "objects/info/alternates"), path.join(common, "objects") + "\n");
  const head = git(source, "rev-parse", "HEAD");
  const file = "backend/src/task-contract/scheduled-verification.ts";
  const original = git(source, "show", head + ":" + file);
  const regression = original.replace(
    "let outcome = params.parsed.outcome;",
    'let outcome = params.prompt.includes("重复校验逻辑") && params.parsed.outcome === "succeeded" ? "failed" as const : params.parsed.outcome;',
  );
  assert.notEqual(regression, original);
  const stream = [
    "commit refs/heads/main",
    "committer Fixture <fixture@example.invalid> 1700000000 +0000",
    "data 10",
    "regression",
    "from " + head,
    "M 100644 inline " + file,
    "data " + Buffer.byteLength(regression),
    regression,
    "",
    "done",
    "",
  ].join("\n");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: origin, input: stream });
  git(root, "clone", "-q", "--shared", origin, repo);
  symlinkSync(path.join(source, "node_modules"), path.join(repo, "node_modules"), "dir");
  for (const dir of ["backend", "packages/shared", "packages/config-node", "packages/agent-history-node"]) {
    const deps = path.join(dir, "node_modules");
    if (existsSync(path.join(source, deps)))
      cpSync(path.join(source, deps), path.join(repo, deps), { recursive: true, verbatimSymlinks: true });
  }
  const previousHome = process.env.RUNWEAVE_EVAL_HOME,
    previousPath = process.env.PATH;
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "gh"), '#!/bin/sh\n[ "$1 $2" = "pr list" ] || exit 77\necho "[]"\n', {
    mode: 0o700,
  });
  process.env.RUNWEAVE_EVAL_HOME = path.join(root, "archives");
  process.env.PATH = bin + path.delimiter + previousPath;
  const sources = {
    stateRoot: root,
    scheduledDb: path.join(root, "schedule.sqlite"),
    supervisionDir: path.join(root, "supervision"),
  };
  try {
    await verifyProductionCaptures(source, sources);
    const suite = "task-supervision";
    for (let i = 0; i < 2; i++) {
      const run = spawnSync(
        path.join(repo, "backend/node_modules/.bin/tsx"),
        [
          "evals/tools/cli.mts",
          "run",
          "--case",
          "TS-SCH-01",
          "--suite",
          suite,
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
      assert.ok(
        readRunEvidence(JSON.parse(run.stdout).runId, suite, "TS-SCH-01", repo).evidence.reproducedFailure,
      );
    }
    await refreshHarnessFacts(sources);
    const facts = new DatabaseSync(path.join(root, "harness-facts/index.sqlite"), { readOnly: true });
    let fp: string;
    try {
      const failures = facts
        .prepare("SELECT body FROM facts WHERE source='eval' AND json_extract(body,'$.overallPassed')=0")
        .all();
      assert.equal(failures.length, 2);
      const s = classify("eval", JSON.parse(String(failures[0]!.body)))!;
      fp = failureFingerprint(s.suite, s.failureClass, s.code!, s.targetKey);
    } finally {
      facts.close();
    }
    // Exercise the real repair transition and stop at its existing worktree-ownership guard.
    mkdirSync(path.join(repo, ".worktree", "auto-fix-" + fp.slice(0, 24)), { recursive: true });
    const result = await cycle({ ...sources, mode: "pr_only", repo, health });
    assert.ok("preparation" in result);
    assert.deepEqual(result.preparation, {
      attempted: 1,
      synthesized: 1,
      reproduced: 1,
      dormant: 0,
      uncapturable: 0,
      needsCanary: 0,
    });
    assert.equal(result.status, "worktree_already_exists");
    const db = openIncidentDb(root);
    try {
      const row = db.prepare("SELECT * FROM incidents WHERE failureFingerprint=?").get(fp)!;
      assert.equal(row.status, "fix_in_progress");
      const e = readRunEvidence(String(row.beforeRunId), suite, String(row.caseId), repo).evidence;
      assert.ok(e.deterministic && e.reproducedFailure && e.commit === git(repo, "rev-parse", "main"));
    } finally {
      db.close();
    }
    await verifyPreparationOutcomes(path.join(root, "outcomes"), repo, health);
    console.log(
      "PASS native eval failures -> cycle harvest -> private case -> clean-main zero-call Red -> advanceRepair fix_in_progress",
    );
  } finally {
    if (previousHome === undefined) delete process.env.RUNWEAVE_EVAL_HOME;
    else process.env.RUNWEAVE_EVAL_HOME = previousHome;
    process.env.PATH = previousPath;
  }
}
