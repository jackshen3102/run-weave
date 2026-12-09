// pnpm --dir backend exec tsx ../scripts/verify/daily-overview-harness.mts
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { access, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import {
  ConfigurationStore,
  initializeConfiguration,
  prepareInitialConfiguration,
} from "../../packages/config-node/src/index.ts";
import type { QualityService } from "../../backend/src/quality-workflow/service.ts";
import type { ScheduledTaskService } from "../../backend/src/scheduled-tasks/service.ts";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";
import { readHarnessFacts } from "../../backend/src/daily-overview/harness-facts-reader.ts";

const tmp = await mkdtemp(path.join(tmpdir(), "daily-harness-"));
const config = { kind: "dev" as const, instanceId: "daily-harness-fixture", configRoot: tmp };
const require = createRequire(new URL("../../backend/package.json", import.meta.url));
const Database = require("better-sqlite3");
const HOUR = 3_600_000;
const now = Math.floor(Date.now() / 1000) * 1000;
const iso = (offsetMs = 0) => new Date(now + offsetMs).toISOString();
const pathCanary = path.posix.join("/", "Users", "runweave-fixture", "overview");
const tokenCanary = "ghp_PRIVATE_FIXTURE";
const prUrl = "https://github.com/example/task-harness/pull/123";
const index = path.join(tmp, "harness-facts", "index.sqlite");
const options = { harnessIndexPath: index, now: () => now };
const sources = {
  stateRoot: tmp,
  scheduledDb: path.join(tmp, "missing-tasks"),
  supervisionDir: path.join(tmp, "supervision"),
};
const refresh = () => refreshHarnessFacts(sources);
let issues: Array<{ status: string; nextReviewAt: string | null }> = [];
const quality = {
  capabilities: () => ({ enabled: true }),
  ledger: async () => ({ issues }),
  coverage: async () => ({}),
};
const tasks = { dailyOverviewRuns: async () => ({ abnormalTasks: [], baselineRuns: [] }) };
function edit(sql: string) {
  const db = new Database(index);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

try {
  new ConfigurationStore(config).initialize(
    prepareInitialConfiguration(config, { username: "fixture", password: "isolated-fixture-password" }),
  );
  initializeConfiguration(config);
  process.env.RUNWEAVE_EVAL_HOME = path.join(tmp, "evals");
  const { DailyOverviewService } = await import("../../backend/src/daily-overview/service.ts");
  const service = new DailyOverviewService(
    tmp,
    tasks as unknown as ScheduledTaskService,
    quality as unknown as QualityService,
    undefined,
    options,
  );

  assert.ok(!("harnessAnomalies" in (await service.overview())));
  await assert.rejects(access(index), { code: "ENOENT" });
  console.log("PASS absent index stays absent; no Harness section");

  issues = [
    { status: "observing", nextReviewAt: iso(-1) },
    { status: "observing", nextReviewAt: iso() },
    { status: "observing", nextReviewAt: iso(1) },
    { status: "observing", nextReviewAt: null },
    { status: "closed", nextReviewAt: iso(-1) },
  ];
  const qualityOnly = await service.overview();
  assert.deepEqual(
    [
      qualityOnly.qualityAnomalies.overdueObservingCount,
      qualityOnly.filteredNormalCounts.closedOrObservingQualityCount,
    ],
    [1, 4],
  );
  issues = [];
  console.log("PASS review deadline at -1 / 0 / +1 ms; overdue=1 filtered=4");

  await refresh(); // Use the real writer's v1 schema in the isolated state root.
  const db = new Database(index);
  const add = db.prepare("INSERT INTO facts VALUES (?,?,?,'')");
  function fact(source: string, id: string, fields: object) {
    add.run(
      source,
      id,
      JSON.stringify({
        suite: "task-supervision",
        createdAt: iso(-HOUR),
        title: pathCanary,
        summary: tokenCanary,
        ...fields,
      }),
    );
  }
  fact("eval", "pass", { status: "completed", overallPassed: true });
  fact("eval", "fail", { status: "completed", overallPassed: false });
  fact("eval", "skip", { status: "completed", overallPassed: true, skipJudge: true });
  fact("eval", "active", { status: "running", skipJudge: true });
  fact("eval", "incomplete", { status: "abandoned_incomplete" });
  fact("eval", "integrity", { status: "integrity_failed", overallPassed: false });
  fact("eval", "older", { status: "completed", overallPassed: false, createdAt: iso(-25 * HOUR) });
  fact("eval", "future", { status: "completed", overallPassed: false, createdAt: iso(HOUR) });
  fact("calibration", "old-rubrics", { freshness: "stale", passed: true });
  fact("calibration", "failed", { freshness: "fresh", passed: false });
  fact("incident", "already-done", { status: "merged" });
  fact("incident", pathCanary, { status: "pr_open", prUrl, suite: tokenCanary, createdAt: iso(-200 * HOUR) });
  fact("incident", "bad-url", {
    status: "pr_open",
    prUrl: prUrl + "?token=" + tokenCanary,
    createdAt: iso(-201 * HOUR),
  });
  db.close();

  const before = await readFile(index);
  const mtime = (await stat(index)).mtimeMs;
  const result = await service.overview();
  const anomalies = result.harnessAnomalies!;
  assert.equal(anomalies.liveness.status, "healthy");
  assert.equal(result.filteredNormalCounts.healthyHarnessEvalCount, 1);
  assert.deepEqual(anomalies.evalHealth, {
    failedRunCount: 2,
    abandonedIncompleteCount: 1,
    integrityFailedCount: 1,
    skipJudgeRunCount: 1,
    staleOrFailedCalibrationCount: 2,
  });
  assert.deepEqual(
    anomalies.items.map((item) => [item.kind, item.prUrl, item.suite]),
    [
      ["evolution_mr_pending", prUrl, null],
      ["evolution_mr_pending", null, "task-supervision"],
    ],
  );
  assert.equal((await service.overview(168)).harnessAnomalies!.evalHealth.failedRunCount, 3);
  const serialized = JSON.stringify(result);
  for (const privateText of ["/Users/", "~/.runweave", tmp, tokenCanary])
    assert.ok(!serialized.includes(privateText));
  assert.deepEqual(await readFile(index), before);
  assert.equal((await stat(index)).mtimeMs, mtime);
  assert.deepEqual(await readdir(path.dirname(index)), ["index.sqlite"]);
  console.log(
    "PASS 24h/7d counts, persistent incidents, top 2, safe PR links, no private strings or write side effects",
  );

  edit("UPDATE facts SET body=json_set(body,'$.status','circuit_broken') WHERE id='bad-url'");
  assert.equal((await service.overview()).harnessAnomalies?.items[0]?.kind, "evolution_circuit_broken");
  edit("DELETE FROM facts WHERE source='incident'");
  assert.deepEqual((await service.overview()).harnessAnomalies?.items.map(item => item.kind), ["eval_regression", "eval_regression"]);
  edit("DELETE FROM facts WHERE id <> 'pass'");
  const healthy = await service.overview();
  assert.ok(!("harnessAnomalies" in healthy));
  assert.equal(healthy.filteredNormalCounts.healthyHarnessEvalCount, 1);
  await utimes(index, new Date(iso(-36 * HOUR)), new Date(iso(-36 * HOUR)));
  assert.equal((await service.overview()).harnessAnomalies, undefined);
  await utimes(index, new Date(iso(-36 * HOUR - 1000)), new Date(iso(-36 * HOUR - 1000)));
  const stale = (await service.overview()).harnessAnomalies!;
  assert.deepEqual([stale.liveness.status, stale.items[0]?.kind], ["stale", "liveness_stale"]);
  edit("DELETE FROM facts");
  await utimes(index, new Date(iso(-48 * HOUR)), new Date(iso(-48 * HOUR)));
  assert.equal((await refresh()).changed, 0);
  assert.equal((await service.overview()).harnessAnomalies, undefined);
  console.log("PASS healthy hidden; 36h boundary; successful unchanged refresh clears stale alert");

  const perf = new Database(index);
  const insert = perf.prepare("INSERT INTO facts VALUES ('eval', ?, ?, '')");
  perf.transaction(() => {
    for (let i = 0; i < 1000; i++)
      insert.run(
        String(i),
        JSON.stringify({ status: "completed", overallPassed: true, createdAt: iso(-HOUR) }),
      );
  })();
  perf.close();
  const times: number[] = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    const projection = await readHarnessFacts(options, now, 24);
    times.push(performance.now() - start);
    assert.equal(projection.healthyHarnessEvalCount, 1000);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
  assert.ok(p95 < 50, `reader p95=${p95.toFixed(1)} ms`);
  console.log(`PASS read-only projection 1000 evals, 12 reads, p95=${p95.toFixed(1)} ms`);

  edit("PRAGMA user_version=2");
  const unsupported = (await service.overview()).harnessAnomalies!;
  assert.deepEqual([unsupported.liveness.status, unsupported.items.length], ["unreadable", 1]);
  await writeFile(index, "corrupt " + pathCanary);
  const corrupt = (await service.overview()).harnessAnomalies!;
  assert.deepEqual([corrupt.liveness.status, corrupt.items[0]?.kind], ["unreadable", "liveness_stale"]);
  assert.ok(!JSON.stringify(corrupt).includes(pathCanary));
  await service.dispose();
  console.log("PASS unsupported schema and corrupt file each expose one unreadable alert");
} finally {
  await rm(tmp, { recursive: true, force: true });
}
