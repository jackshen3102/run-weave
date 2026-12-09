// pnpm --dir backend exec tsx ../scripts/verify/harness-facts.mts
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TaskSupervisionStore } from "../../backend/src/task-supervision/store.ts";
import { initialSchemaSql } from "../../backend/src/scheduled-tasks/storage/migrations/001-initial-schema.ts";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";

import { verifyHarvestLifecycle } from "./harness-harvest-lifecycle.mts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(path.join(root, "backend/package.json"));
const Database = require("better-sqlite3");
const { EVAL_SUITES } = require(
  path.join(root, "evals/core/types.ts"),
) as typeof import("../../evals/core/types.ts");
const tmp = await mkdtemp(path.join(tmpdir(), "rw-harness-facts-"));
const evalHome = path.join(tmp, "evals");
process.env.RUNWEAVE_EVAL_HOME = evalHome;
const scheduledDb = path.join(tmp, "scheduled-tasks.sqlite");
const supervisionDir = path.join(tmp, "task-supervision");
const store = new TaskSupervisionStore(supervisionDir);
const secret = "PRIVATE_FIXTURE_BODY_DO_NOT_INDEX";
const at = "2026-12-08T10:11:12.000Z";
const index = path.join(tmp, "harness-facts", "index.sqlite");
const refresh = () => refreshHarnessFacts({ scheduledDb, supervisionDir, stateRoot: tmp });
async function json(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}
function rows(): Array<{ source: string; id: string; body: string; signature: string }> {
  const db = new Database(index, { readonly: true, fileMustExist: true });
  try {
    assert.equal(db.pragma("user_version", { simple: true }), 1);
    return db.prepare("SELECT * FROM facts ORDER BY source,id").all();
  } finally {
    db.close();
  }
}
function body(source: string, id: string) {
  const row = rows().find((r) => r.source === source && r.id === id);
  assert.ok(row, `missing fact: ${source}/${id}`);
  return JSON.parse(row.body);
}
function evalCli(args: string[], codes: number[]) {
  const res = spawnSync(
    path.join(root, "backend/node_modules/.bin/tsx"),
    ["evals/tools/cli.mts", ...args, "--json"],
    {
      cwd: root,
      env: { ...process.env, PATH: tmp + path.delimiter + process.env.PATH, RUNWEAVE_EVAL_SKIP_JUDGE: "0" },
      encoding: "utf8",
    },
  );
  assert.ok(codes.includes(res.status ?? -1), String(res.error ?? res.stderr));
  return JSON.parse(res.stdout);
}
try {
  const replay = evalCli(["run", "--suite", "terminal-state", "--mode", "replay", "--skip-ios"], [0]);
  const manifest = JSON.parse(await readFile(path.join(replay.runDir, "manifest.json"), "utf8"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  assert.equal(manifest.repoHead, git("rev-parse", "HEAD"));
  assert.equal(manifest.repoBranch, git("rev-parse", "--abbrev-ref", "HEAD"));
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(replay.counts.totalCases > 0, "expected actual terminal-state replay output");
  console.log(
    `PASS terminal-state manifest (replay cases=${replay.counts.totalCases}, passed=${replay.overallPassed})`,
  );

  // Only the external judge is stubbed. The CLI loads, hashes and persists actual suite inputs.
  await writeFile(
    path.join(tmp, "agy"),
    `#!/bin/sh\nprintf '%s\\n' '{"score":3,"verdict":"pass","reason":"fixture"}'\n`,
    { mode: 0o700 },
  );
  const report = evalCli(
    ["calibrate-judge", "--suite", "task-supervision", "--judge-provider", "agy"],
    [0, 1],
  );
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.repoHead, manifest.repoHead);
  assert.ok(Number.isFinite(Date.parse(report.createdAt)));
  assert.match(report.rubricsSha256, /^[a-f0-9]{64}$/);
  assert.match(report.exemplarsSha256, /^[a-f0-9]{64}$/);
  assert.ok(report.sampleCount > 0);
  const calId = path.basename(report.reportPath);
  const legacy = "20261208T101112Z-task-supervision.json";
  await json(path.join(evalHome, "calibrations", legacy), {
    suite: report.suite,
    passed: false,
    sampleCount: 5,
    cohenKappaVerdict: 0.4,
    weightedKappaScore: 0.5,
  });

  const scheduled = new Database(scheduledDb);
  scheduled.exec(initialSchemaSql);
  scheduled.pragma("foreign_keys=OFF");
  scheduled
    .prepare("INSERT INTO scheduled_runs VALUES ('run1','task1','failed','manual',?,'once',?,NULL,NULL,?)")
    .run(
      at,
      at,
      JSON.stringify({
        finishedAt: at,
        outcome: "failed",
        snapshot: { prompt: secret },
        error: { code: "timeout", message: secret },
      }),
    );
  scheduled.close();

  const journal = await store.load();
  // Seed a pre-upgrade decision in the real persisted schema, then close via the store's normal removal transaction.
  const source = new Database(path.join(supervisionDir, "supervision.sqlite"));
  const schema = () => source.prepare("SELECT name,sql FROM sqlite_schema ORDER BY name").all();
  const originalSchema = schema();
  source
    .prepare("INSERT INTO watches VALUES (?,?)")
    .run(
      "w",
      JSON.stringify({ status: "paused", pauseReason: "continuation_limit", updatedAt: at, goal: secret }),
    );
  const add = source.prepare(
    "INSERT INTO decisions(id,watch_id,thread_id,reply_id,turn_id,summary,input) VALUES (?,'w','t','r','t',?,?)",
  );
  for (const outcome of ["completed", "blocked"])
    add.run(
      outcome,
      JSON.stringify({ outcome, createdAt: at, reason: secret, durationMs: 7, delivery: "not_requested" }),
      secret,
    );

  for (const suite of EVAL_SUITES) {
    const dir = path.join(evalHome, "runs", suite);
    await json(path.join(dir, "manifest.json"), {
      schemaVersion: 1,
      suite,
      runId: suite,
      skipJudge: true,
      repoHead: manifest.repoHead,
    });
    await json(path.join(dir, "summary.json"), {
      suite,
      runId: suite,
      overallPassed: false,
      counts: { totalTrials: 1, passedTrials: 0 },
      goal: { overallPassAt1: 0 },
      guardrails: { vetoCount: 1, latencyMs: { p50: 11, p95: 15 } },
      vetoTriggered: true,
    });
    await json(path.join(dir, "trials.jsonl"), {
      runId: suite,
      suite,
      candidateOutput: secret,
      metadata: suite === "task-supervision" ? { integrityViolation: "MISSING_SCHEDULED_TRIAL" } : {},
    });
  }
  const incomplete = path.join(evalHome, "runs", "incomplete");
  await json(path.join(incomplete, "manifest.json"), {
    suite: "skill-routing",
    runId: "incomplete",
    skipJudge: true,
  });
  await refresh();
  assert.equal(body("eval", "runs/incomplete").status, "running");
  await utimes(path.join(incomplete, "manifest.json"), 1, 1);
  const solo = path.join(evalHome, "terminal-state/runs/solo/summary.json");
  await json(solo, {
    runId: "solo",
    completedAt: at,
    counts: { totalTrials: 2, passed: 1, failed: 1, inconclusive: 0 },
    vetoCounts: { identityLossCount: 1 },
    results: [{ durationMs: 4, detail: secret }, { durationMs: 9 }],
    unmetPass3Scenarios: [],
  });

  await refresh();
  assert.equal(body("scheduled", "run1").errorCode, "timeout");
  const active = rows().filter((r) => r.source === "supervision");
  assert.deepEqual(active.map((r) => JSON.parse(r.body).code).sort(), ["blocked", "continuation_limit"]);
  assert.equal(body("eval", "runs/incomplete").status, "abandoned_incomplete");
  assert.equal(body("eval", "runs/task-supervision").status, "integrity_failed");
  for (const suite of EVAL_SUITES.filter((s) => s !== "task-supervision")) {
    const r = body("eval", "runs/" + suite);
    assert.deepEqual([r.status, r.skipJudge, r.vetoCount, r.latencyP95Ms], ["completed", true, 1, 15]);
  }
  assert.equal(body("eval", "runs/" + replay.runId).status, "completed");
  const live = body("eval", "terminal-state/runs/solo");
  assert.deepEqual([live.status, live.passed, live.vetoCount, live.latencyP95Ms], ["completed", 1, 1, 9]);
  assert.equal(body("calibration", calId).freshness, "fresh");
  assert.deepEqual(
    [body("calibration", legacy).freshness, body("calibration", legacy).createdAt],
    ["unknown", at],
  );
  assert.equal(body("calibration", calId).sampleCount, report.sampleCount);
  console.log(
    "PASS scheduled + 9 suites + terminal-state both layouts; missing summary, skipJudge, integrity failure, veto and latency",
  );

  const archiveDir = path.join(supervisionDir, "failure-summaries");
  await writeFile(archiveDir, "fixture obstruction");
  await assert.rejects(store.save(journal, [{ watchId: "w", remove: true }]));
  assert.equal(source.prepare("SELECT count(*) n FROM decisions").get().n, 2);
  await rm(archiveDir);
  await store.save(journal, [{ watchId: "w", remove: true }]);
  assert.equal(source.prepare("SELECT count(*) n FROM decisions").get().n, 0);
  assert.deepEqual(schema(), originalSchema);
  source.close();
  store.close();
  await refresh();
  assert.deepEqual(
    rows().filter((r) => r.source === "supervision"),
    active,
  );
  const archive = path.join(archiveDir, (await readdir(archiveDir))[0]!);
  assert.ok(!(await readFile(archive, "utf8")).includes(secret));
  console.log(
    "PASS archive failure preserves source; successful close preserves both failure facts and source schema",
  );

  const { loadMergedExemplarsAndRubrics } = require(path.join(root, "evals/core/manifest.ts"));
  const { exemplars } = loadMergedExemplarsAndRubrics(root, report.suite);
  await json(path.join(evalHome, "suites", report.suite, "exemplars/user-exemplars.yaml"), {
    suite: report.suite,
    deletedIds: [exemplars[0].id],
  });
  assert.equal((await refresh()).changed, 1);
  assert.equal(body("calibration", calId).freshness, "stale");
  console.log(
    "PASS calibration provenance; current, changed user exemplars and legacy timestamp/hash fallback",
  );

  await json(path.join(incomplete, "summary.json"), {
    suite: "skill-routing",
    runId: "incomplete",
    overallPassed: true,
    counts: { totalTrials: 1, passedTrials: 1 },
  });
  assert.equal((await refresh()).changed, 1);
  assert.equal(body("eval", "runs/incomplete").status, "integrity_failed");
  await json(path.join(incomplete, "trials.jsonl"), { runId: "incomplete", suite: "skill-routing" });
  assert.equal((await refresh()).changed, 1);
  assert.equal(body("eval", "runs/incomplete").status, "completed");
  await rm(path.dirname(solo), { recursive: true });
  const removed = await refresh();
  assert.equal(removed.removed, 1);
  const unchanged = await refresh();
  assert.deepEqual([unchanged.changed, unchanged.removed], [0, 0]);
  const before = rows();
  assert.ok(!(await readFile(index)).includes(Buffer.from(secret)));
  assert.equal((await stat(index)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(index))).mode & 0o777, 0o700);
  await rm(index);
  const rebuilt = JSON.parse(
    execFileSync(
      path.join(root, "backend/node_modules/.bin/tsx"),
      [
        "scripts/harness-facts/refresh.mts",
        "--state-root",
        tmp,
        "--scheduled-db",
        scheduledDb,
        "--supervision-dir",
        supervisionDir,
      ],
      { cwd: root, encoding: "utf8" },
    ),
  );
  assert.deepEqual(rows(), before);
  console.log(
    `PASS idempotent refresh changed=0 removed=0; rebuild identical rows=${rebuilt.changed}; 0700/0600; private text absent`,
  );
  await verifyHarvestLifecycle(path.join(tmp,"lifecycle"), root);
} finally {
  store.close();
  await rm(tmp, { recursive: true, force: true });
}
