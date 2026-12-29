import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runEvolutionHarvest } from "../../evolution-loop/harvester/index.mts";
import { computeNorthStarMetrics } from "../../evolution-loop/metabolism/north-star.mts";
import { selectRepairCandidates } from "../../evolution-loop/cli.mts";
import {
  getLivingCasesFilePath,
  getLivingCorpusStatus,
  runCorpusMetabolism,
} from "../../evolution-loop/harvester/living-corpus.mts";
import {
  loadBackendPackage,
  loadBetterSqlite3,
  openEvolutionLedger,
} from "../../evolution-loop/ledger/store.mts";
import { migrateLocalSchedules } from "../../evolution-loop/migrate-schedules.mts";
import { runAllP1ReproChecks } from "./p1-repro-cases.mts";

const Database = loadBetterSqlite3();
const YAML = loadBackendPackage<{ parse(s: string): unknown; stringify(v: unknown): string }>("yaml");

const NOW_ISO = "2026-12-10T04:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const DAY_MS = 24 * 60 * 60 * 1000;
const FIXTURE_MAC_HOME = path.posix.join("/", "Users", "fixture-user");

function seedEvidenceAndPerf(stateRoot: string): void {
  const dir = path.join(stateRoot, "quality-workflow");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const evDb = new Database(path.join(dir, "evidence.sqlite"));
  evDb.exec(`
    CREATE TABLE state (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE events (receiveId INTEGER PRIMARY KEY AUTOINCREMENT, sourceId TEXT, streamId TEXT, seq INTEGER, receivedAt TEXT, hash TEXT, bytes INTEGER, body TEXT);
    CREATE TABLE operation_durations (opKey TEXT PRIMARY KEY, client TEXT, action TEXT, appVersion TEXT, buildId TEXT, sourceRevision TEXT, sourceState TEXT, elapsedMs INTEGER, receiveId INTEGER, at TEXT);
  `);
  evDb.prepare("INSERT INTO state VALUES (1, ?)").run(
    JSON.stringify({
      ledger: {
        schemaVersion: 1,
        revision: 3,
        issues: [{ issueId: "q-1", groupKey: "ws_reconnect_flap", firstAt: NOW_ISO, lastAt: NOW_ISO, status: "open", summary: `WS reconnect storm on ${FIXTURE_MAC_HOME}/repo`, cause: "backoff reset", evidenceIds: [1] }],
      },
    }),
  );
  const insEv = evDb.prepare("INSERT INTO events(sourceId, streamId, seq, receivedAt, hash, bytes, body) VALUES (?, ?, ?, ?, 'h', 100, ?)");
  insEv.run("be", "s1", 1, NOW_ISO, JSON.stringify({ action: "backend_incident", stage: "failed", failureCode: "backend.event_loop.stalled", status: 503, client: "backend", sourceRevision: "abc1234", at: NOW_ISO, message: "stalled with token sk-secret1234567890123456" }));
  insEv.run("dt", "s2", 1, NOW_ISO, JSON.stringify({ action: "terminal_send", stage: "unknown", failureCode: "terminal_state_stuck", client: "desktop", sourceRevision: "abc1234", at: NOW_ISO }));
  insEv.run("dt", "s2", 2, NOW_ISO, JSON.stringify({ action: "terminal_send", stage: "confirmed", elapsedMs: 120, client: "desktop", sourceRevision: "abc1234", at: NOW_ISO }));
  const recovery = evDb.prepare("INSERT INTO operation_durations VALUES (?,'desktop','connection_recover','1.0','b1','abc1234','clean',?,?,?)");
  recovery.run("events|launch|connection_recover|op1", 6500, 1, NOW_ISO);
  recovery.run("events|launch|connection_recover|op3", 1255, 3, NOW_ISO);
  evDb.prepare("INSERT INTO operation_durations VALUES ('op2','desktop','terminal_send','1.0','b1','abc1234','clean',110,2,?)").run(NOW_ISO);
  evDb.close();

  const perfDb = new Database(path.join(dir, "perf-telemetry.sqlite"));
  perfDb.exec(`CREATE TABLE perf_records (id INTEGER PRIMARY KEY AUTOINCREMENT, sourceId TEXT, streamId TEXT, seq INTEGER, kind TEXT, client TEXT, appVersion TEXT, buildId TEXT, sourceRevision TEXT, sourceState TEXT, at TEXT, bytes INTEGER, body TEXT);`);
  const insPerf = perfDb.prepare("INSERT INTO perf_records(sourceId, streamId, seq, kind, client, appVersion, buildId, sourceRevision, sourceState, at, bytes, body) VALUES ('s','st',?,?, 'desktop','1.0','b1','abc1234','clean',?,100,?)");
  insPerf.run(1, "terminal_output_paint", NOW_ISO, JSON.stringify({ kind: "terminal_output_paint", writeMs: 20, paintMs: 420 }));
  insPerf.run(2, "terminal_render_jank", NOW_ISO, JSON.stringify({ kind: "terminal_render_jank", maxLongTaskMs: 650, countInWindow: 3 }));
  insPerf.run(3, "terminal_output_paint", NOW_ISO, JSON.stringify({ kind: "terminal_output_paint", writeMs: 12, paintMs: 45 }));
  insPerf.run(4, "connection_recover_stages", NOW_ISO, JSON.stringify({ launchId: "launch", operationId: "op1", recoveryMs: 635 }));
  insPerf.run(5, "connection_recover_stages", NOW_ISO, JSON.stringify({ launchId: "other", operationId: "op1", recoveryMs: 183, wsHandshakeMs: 394 }));
  insPerf.run(6, "connection_recover_stages", NOW_ISO, JSON.stringify({ wsHandshakeMs: 537 }));
  insPerf.run(7, "terminal_output_paint", NOW_ISO, JSON.stringify({ paintMs: 0 }));
  // At 40 interactions P95 is the third slowest, below both full recoveries.
  for (let seq = 8; seq <= 40; seq++) insPerf.run(seq, "terminal_output_paint", NOW_ISO, '{"paintMs":16}');
  perfDb.close();
}

function seedSupervisionAndScheduled(stateRoot: string): void {
  const supDir = path.join(stateRoot, "task-supervision");
  fs.mkdirSync(supDir, { recursive: true, mode: 0o700 });
  const supDb = new Database(path.join(supDir, "supervision.sqlite"));
  supDb.exec(`
    CREATE TABLE watches (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE decisions (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, watch_id TEXT NOT NULL, thread_id TEXT NOT NULL, reply_id TEXT NOT NULL, turn_id TEXT NOT NULL, summary TEXT NOT NULL, input TEXT NOT NULL, contract TEXT, verdict TEXT);
  `);
  supDb.prepare("INSERT INTO watches VALUES ('w1', ?)").run(JSON.stringify({ watchId: "w1", status: "error", pauseReason: "continuation_limit", error: "reached max retries" }));
  supDb.prepare("INSERT INTO watches VALUES ('w2', ?)").run(JSON.stringify({ watchId: "w2", status: "watching" }));
  const insDec = supDb.prepare("INSERT INTO decisions(id, watch_id, thread_id, reply_id, turn_id, summary, input, contract, verdict) VALUES (?,?,?,?,?,?,?,?,?)");
  insDec.run("d1", "w1", "t1", "r1", "turn1", JSON.stringify({ decisionId: "d1", outcome: "blocked", reason: "missing verification", delivery: "observed", model: "codex", createdAt: NOW_ISO }), JSON.stringify({ task: { text: `Fix parser in ${FIXTURE_MAC_HOME}/app` }, currentReply: { role: "assistant", text: "done" } }), "{}", JSON.stringify({ status: "incomplete", forbiddenViolations: [{ code: "no_destructive_git" }] }));
  insDec.run("d2", "w1", "t1", "r2", "turn2", JSON.stringify({ decisionId: "d2", outcome: "completed", reason: "all checks green", delivery: "observed", model: "agy", createdAt: NOW_ISO }), JSON.stringify({ task: { text: "Summarize docs" }, currentReply: { role: "assistant", text: "summary ready" } }), "{}", JSON.stringify({ status: "succeeded" }));
  // Guardrail decisions on healthy watch (normal blocked clarification & draft_unconfirmed) must NOT create fault issues.
  insDec.run("d3", "w2", "t2", "r3", "turn3", JSON.stringify({ decisionId: "d3", outcome: "blocked", reason: "waiting for user confirmation", delivery: "not_requested", model: "codex", createdAt: NOW_ISO }), JSON.stringify({ task: { text: "Ask first" }, currentReply: { role: "assistant", text: "Need decision" } }), "{}", JSON.stringify({ status: "needs_clarification" }));
  insDec.run("d4", "w2", "t2", "r4", "turn4", JSON.stringify({ decisionId: "d4", outcome: "continue", reason: "next step ready", delivery: "not_requested", deliveryBlock: "draft_unconfirmed", model: "codex", createdAt: NOW_ISO }), JSON.stringify({ task: { text: "Continue work" }, currentReply: { role: "assistant", text: "Step 1 done" } }), "{}", JSON.stringify({ status: "partial" }));
  supDb.close();

  const schDir = path.join(stateRoot, "scheduled-tasks");
  fs.mkdirSync(schDir, { recursive: true, mode: 0o700 });
  const schDb = new Database(path.join(schDir, "scheduled-tasks.sqlite"));
  schDb.exec(`
    CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE scheduled_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger_kind TEXT NOT NULL, scheduled_for TEXT NOT NULL, occurrence_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
  `);
  const insTask = schDb.prepare("INSERT INTO scheduled_tasks VALUES (?,?,?,?,?,?,?)");
  insTask.run("t-codex", 1, "nightly-check", 1, NOW_ISO, null, JSON.stringify({ id: "t-codex", revision: 1, name: "nightly-check", provider: "codex", prompt: "check", executionPolicy: "full-access", schedule: { kind: "daily", timezone: "Asia/Shanghai", localTime: "01:00" }, misfirePolicy: { mode: "skip" }, enabled: true, nextRunAt: NOW_ISO, createdAt: NOW_ISO, updatedAt: NOW_ISO, deletedAt: null }));
  const insRun = schDb.prepare("INSERT INTO scheduled_runs VALUES (?,?,?,?,?,?,?,?)");
  insRun.run("run-1", "t-codex", "failed", "scheduled", NOW_ISO, "occ-1", NOW_ISO, JSON.stringify({ id: "run-1", taskId: "t-codex", status: "failed", outcome: "failed", finishedAt: NOW_ISO, error: { code: "provider_timeout", message: "timed out" }, continuation: { count: 2, stopReason: "max_attempts" }, snapshot: { name: "nightly-check", provider: "agy", prompt: "run check" } }));
  insRun.run("run-2", "t-codex", "completed", "scheduled", NOW_ISO, "occ-2", NOW_ISO, JSON.stringify({ id: "run-2", taskId: "t-codex", status: "completed", outcome: "succeeded", finishedAt: NOW_ISO, error: null, snapshot: { name: "nightly-check", provider: "codex", prompt: "run check" } }));
  schDb.close();
}

function seedActivityAndSessionSearch(stateRoot: string): void {
  const actDir = path.join(stateRoot, "activity");
  fs.mkdirSync(actDir, { recursive: true, mode: 0o700 });
  const actDb = new Database(path.join(actDir, "activity.sqlite"));
  actDb.exec(`
    CREATE TABLE behavior_facts (
      activity_offset INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, event_name TEXT NOT NULL,
      occurred_at_ms INTEGER NOT NULL, actor_type TEXT NOT NULL, actor_agent TEXT, source_revision TEXT,
      terminal_session_id TEXT, thread_id TEXT, run_id TEXT, result_status TEXT, result_code TEXT, payload_json TEXT NOT NULL
    );
  `);
  const ins = actDb.prepare("INSERT INTO behavior_facts(event_id, event_name, occurred_at_ms, actor_type, actor_agent, source_revision, terminal_session_id, thread_id, run_id, result_status, result_code, payload_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  // L2 Pattern 1: supervision completed -> user correction within 2 minutes.
  ins.run("e1", "task.supervision.completed", NOW_MS - 180_000, "agent", "codex", "abc1234", "term-1", "th-1", null, "succeeded", null, JSON.stringify({ outcome: "completed", summary: "fixed build" }));
  ins.run("e2", "user.query.submit_requested", NOW_MS - 60_000, "user", null, "abc1234", "term-1", "th-1", null, "succeeded", null, JSON.stringify({ prompt: "没修好，漏了边界条件，重做一下" }));
  // L2 Pattern 2: experience injected -> same error recurs.
  ins.run("e3", "experience.injected", NOW_MS - 120_000, "system", "codex", "abc1234", "term-2", "th-2", null, "succeeded", null, JSON.stringify({ injectedExperienceIds: ["exp-ts-lock"] }));
  ins.run("e4", "agent.tool.completed", NOW_MS - 90_000, "agent", "codex", "abc1234", "term-2", "th-2", null, "failed", "ts_lock_error", JSON.stringify({ errorCode: "ts_lock_error" }));
  // L2 Pattern 3: scheduled succeeded -> manual cancel/rerun.
  ins.run("e5", "scheduled.run.completed", NOW_MS - 100_000, "system", "codex", "abc1234", null, null, "r-9", "succeeded", null, JSON.stringify({ taskId: "daily-job" }));
  ins.run("e6", "scheduled.run.manual_rerun", NOW_MS - 40_000, "user", null, "abc1234", null, null, "r-9", "succeeded", null, JSON.stringify({ taskId: "daily-job" }));
  // 30d distribution samples across trajectory-tracing, handoff-continuity, skill-routing, agent-role-prompts.
  ins.run("e7", "agent.tool.completed", NOW_MS - 30_000, "agent", "codex", "abc1234", "term-3", "th-3", null, "succeeded", null, JSON.stringify({ text: "ran pnpm typecheck" }));
  ins.run("e8", "context.handoff.created", NOW_MS - 25_000, "agent", "agy", "abc1234", "term-3", "th-3", null, "succeeded", null, JSON.stringify({ text: "handoff summary created" }));
  ins.run("e9", "user.query.submit_requested", NOW_MS - 20_000, "user", "codex", "abc1234", "term-4", "th-4", null, "succeeded", null, JSON.stringify({ text: "please run $github-pr skill" }));
  ins.run("e10", "agent.response.observed", NOW_MS - 15_000, "agent", "agy", "abc1234", "term-4", "th-4", null, "succeeded", null, JSON.stringify({ text: "PR created cleanly" }));
  // Routine non-zero exit code on interactive shell tool (e.g. rg no-match exit_code:1) must NOT create trajectory-tracing fault.
  ins.run("e11", "agent.tool.completed", NOW_MS - 10_000, "agent", "codex", "abc1234", "term-5", "th-5", null, "failed", "exit_code:1", JSON.stringify({ text: "rg pattern" }));
  actDb.close();

  const ssDir = path.join(stateRoot, "session-search");
  fs.mkdirSync(ssDir, { recursive: true, mode: 0o700 });
  const ssDb = new Database(path.join(ssDir, "index.sqlite"));
  ssDb.exec(`
    CREATE TABLE sources (id TEXT PRIMARY KEY, provider TEXT, threadId TEXT);
    CREATE TABLE records (id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, occurredAt TEXT, toolName TEXT);
    CREATE TABLE chunks (id INTEGER PRIMARY KEY, recordId TEXT NOT NULL, chat TEXT NOT NULL, act TEXT NOT NULL, output TEXT NOT NULL);
  `);
  ssDb.prepare("INSERT INTO sources VALUES ('src1','codex','th-10')").run();
  ssDb.prepare("INSERT INTO records VALUES ('rec1','src1','assistant',?,NULL)").run(new Date(NOW_MS - 120_000).toISOString());
  ssDb.prepare("INSERT INTO chunks VALUES (1,'rec1','I have completed the requested routing update for skill X.','','')").run();
  ssDb.prepare("INSERT INTO records VALUES ('rec2','src1','user',?,NULL)").run(new Date(NOW_MS - 60_000).toISOString());
  ssDb.prepare("INSERT INTO chunks VALUES (2,'rec2','还是不行，这个 $skill-routing 路由错了','','')").run();
  ssDb.close();
}

function seedExperienceReviewTriageLogs(stateRoot: string): void {
  const expDir = path.join(stateRoot, "experience", "production", "proj1");
  fs.mkdirSync(expDir, { recursive: true, mode: 0o700 });
  const expDb = new Database(path.join(expDir, "store.sqlite"));
  expDb.exec("CREATE TABLE documents (bucket TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (bucket, id));");
  const insDoc = expDb.prepare("INSERT INTO documents VALUES (?,?,?)");
  insDoc.run("jobs", "j1", JSON.stringify({ status: "failed", error: "parse_error", updatedAt: NOW_ISO }));
  insDoc.run("injections", "inj1", JSON.stringify({ id: "exp-1", retriggered: true, outcome: "failed", title: "Avoid stale lock", updatedAt: NOW_ISO }));
  insDoc.run("records", "r1", JSON.stringify({ id: "exp-2", state: "active", title: "Use WAL mode", updatedAt: NOW_ISO }));
  expDb.close();

  const crDir = path.join(stateRoot, "terminal-code-reviews");
  fs.mkdirSync(crDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(crDir, "state.json"),
    JSON.stringify({
      schemaVersion: 1,
      records: [
        { startedAt: NOW_MS - 10_000, run: { reviewId: "rev-fail-1", kind: "code", phase: "failed", errorCode: "review_timeout", errorMessage: "Reviewer timed out", reviewerProvider: "codex", updatedAt: NOW_ISO } },
        { startedAt: NOW_MS - 9_000, run: { reviewId: "rev-rt-fault", kind: "code", phase: "blocked", blockKind: "runtime_fault", error: { code: "terminal_unavailable", message: "Reviewer 终端不可用" }, reviewerProvider: "codex", updatedAt: NOW_ISO } },
        { startedAt: NOW_MS - 8_000, run: { reviewId: "rev-qgate", kind: "code", phase: "blocked", blockKind: "quality_gate", error: { code: "review_incomplete", message: "验收阻塞：存在覆盖缺口" }, delivery: "written", reviewerProvider: "codex", updatedAt: NOW_ISO } },
        { startedAt: NOW_MS - 7_000, run: { reviewId: "rev-human", kind: "code", phase: "blocked", error: { code: "human_control", message: "Reviewer 已由人工接管" }, delivery: "target_changed", reviewerProvider: "codex", updatedAt: NOW_ISO } },
        { startedAt: NOW_MS - 5_000, run: { reviewId: "rev-ok-1", kind: "code", phase: "completed", delivery: "written", findingCount: 0, reviewerProvider: "agy", completedAt: NOW_ISO } },
      ],
    }),
  );

  const rsTriageDir = path.join(stateRoot, "runtime-status-triage");
  fs.mkdirSync(rsTriageDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(rsTriageDir, "state.json"),
    JSON.stringify({
      revision: 2,
      incidents: {
        "inc-await": { id: "inc-await", itemId: "feishu.bridge-lease", state: "awaiting_confirmation", summary: "Awaiting user approval", updatedAt: NOW_MS },
      },
    }),
  );

  const rsDir = path.join(stateRoot, "runtime-status");
  fs.mkdirSync(rsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(rsDir, "electron.json"),
    JSON.stringify({
      instanceId: "stable",
      report: {
        observedAt: NOW_MS,
        items: [
          { id: "electron.process", capabilityId: "desktop", state: "healthy", summary: "ok" },
          { id: "whistle.proxy", capabilityId: "proxy", state: "disabled", attention: "none", summary: "Proxy disabled by user" },
          { id: "app-server.ws", capabilityId: "app-server", state: "error", attention: "error", summary: "App server socket unreachable" },
        ],
      },
    }),
  );

  const logDir = path.join(stateRoot, "logs", "backend");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(logDir, "backend-2026-12-10.jsonl"),
    `${JSON.stringify({ timestamp: NOW_ISO, level: "error", event: "pty.spawn.exception", component: "terminal", message: `Failed to spawn in ${FIXTURE_MAC_HOME}/work` })}\n`,
  );
}

function verifyLedgerContracts(tmpRoot: string): void {
  const ledgerPath = path.join(tmpRoot, "ledger-contract", "ledger.sqlite");
  // Reject inside git repo!
  assert.throws(() => openEvolutionLedger(path.join(process.cwd(), "tmp-bad-ledger.sqlite")), /git repository|Git checkout/i);

  const ledger = openEvolutionLedger(ledgerPath);
  try {
    const dirMode = fs.statSync(path.dirname(ledgerPath)).mode & 0o777;
    const fileMode = fs.statSync(ledgerPath).mode & 0o777;
    assert.equal(dirMode, 0o700, "ledger dir must be 0700");
    assert.equal(fileMode, 0o600, "ledger file must be 0600");

    // Verify all 8 tables & WAL & user_version=1.
    const rawDb = new Database(ledgerPath, { readonly: true });
    const tables = (rawDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of ["source_watermarks", "signals", "issues", "living_cases", "deployments", "deploy_control", "ablation_runs", "leases"]) {
      assert.ok(tables.includes(t), `Missing table: ${t}`);
    }
    assert.equal(rawDb.pragma("user_version", { simple: true }), 1);
    assert.equal(String(rawDb.pragma("journal_mode", { simple: true })).toLowerCase(), "wal");
    rawDb.close();

    // State transitions + auto-reopen after deployment.
    const sig1 = { id: "s1", source: "test", suite: "runtime-quality" as const, fingerprint: "fp-1", severity: "p1" as const, isHealthy: false, sourceRevision: "rev1", occurredAt: "2026-12-01T00:00:00.000Z", payloadRef: null, metadata: {} };
    ledger.upsertSignals([sig1]);
    const iss = ledger.upsertIssueFromSignal({ signal: sig1, failureClass: "err", rootCauseKey: "rk", title: "Test issue", now: "2026-12-01T00:00:00.000Z" });
    assert.equal(iss.status, "detected");
    assert.throws(() => ledger.transitionIssue("fp-1", "merged"), /Illegal issue transition/);

    ledger.transitionIssue("fp-1", "fixing", { branchName: "evolve/runtime-quality/fp1" });
    ledger.transitionIssue("fp-1", "pr_open", { prNumber: 42, prUrl: "https://example/pr/42" });
    assert.equal(ledger.countOpenPrIssues(), 1);
    ledger.transitionIssue("fp-1", "merged", { mergeCommitSha: "sha-merged" });
    ledger.transitionIssue("fp-1", "deploying", { deploymentId: "dep-1" });
    ledger.transitionIssue("fp-1", "deployed_observing", { deployedRevision: "sha-merged", deployedAt: "2026-12-02T00:00:00.000Z" });

    // Unhealthy signal AFTER deployed_at must auto-reopen & boost priority by +200 & clear branch/pr/deployment.
    const prevScore = ledger.getIssue("fp-1")!.priorityScore;
    const sig2 = { ...sig1, id: "s2", occurredAt: "2026-12-03T00:00:00.000Z" };
    const reopened = ledger.upsertIssueFromSignal({ signal: sig2, failureClass: "err", rootCauseKey: "rk", title: "Test issue", now: "2026-12-03T00:00:00.000Z" });
    assert.equal(reopened.status, "reopened_regression");
    assert.equal(reopened.priorityScore, prevScore + 200);
    assert.equal(reopened.branchName, null);
    assert.equal(reopened.prNumber, null);
    assert.equal(reopened.deploymentId, null);

    // Cooldown wakeup.
    ledger.transitionIssue("fp-1", "fixing");
    ledger.transitionIssue("fp-1", "cooled_down", { cooldownUntil: "2026-12-05T00:00:00.000Z", attemptCount: 3 });
    const woken = ledger.wakeExpiredCooldowns("2026-12-06T00:00:00.000Z");
    assert.equal(woken.length, 1);
    assert.equal(woken[0]!.status, "detected");
    assert.equal(woken[0]!.attemptCount, 0);
    assert.ok(woken[0]!.strategyEscalation);

    // Batch rollback & revert recovery.
    ledger.createDeployment({ id: "dep-bad", targetCommitSha: "deadbeef12345678", updateMode: "runtime", prNumbers: [50], issueFingerprints: ["fp-1"], rollbackAnchor: {}, status: "running", healthRevision: null, rollbackReason: null, revertPrUrl: null, preMetrics: null, postMetrics: null, startedAt: NOW_ISO, finishedAt: null });
    ledger.transitionIssue("fp-1", "fixing");
    ledger.transitionIssue("fp-1", "pr_open");
    ledger.transitionIssue("fp-1", "merged");
    ledger.transitionIssue("fp-1", "deploying", { deploymentId: "dep-bad", deployedRevision: "deadbeef12345678" });
    const rb = ledger.markBatchRollback("dep-bad", "health probe timeout", "deadbeef12345678", "/tmp/crash.log", NOW_ISO);
    assert.equal(rb.rolledBackIssues.length, 1);
    assert.equal(rb.rolledBackIssues[0]!.status, "rollback_triggered");
    assert.equal(rb.bootCrashIssue.priorityScore, 1000);
    assert.equal(ledger.getDeployControl().frozenBadCommit, "deadbeef12345678");

    const rec = ledger.recoverBatchAfterRevert("deadbeef12345678", NOW_ISO);
    assert.equal(rec.length, 1);
    assert.equal(rec[0]!.status, "detected");
    assert.equal(rec[0]!.attemptCount, 1);
    assert.equal(ledger.getDeployControl().frozenBadCommit, null);

    // Three-tier leases + dead PID reclaim.
    const acq1 = ledger.acquireLease("cycle:global", 180, NOW_ISO);
    assert.equal(acq1.acquired, true);
    const acq2 = ledger.acquireLease("cycle:global", 180, NOW_ISO);
    assert.equal(acq2.acquired, false);
    if (acq1.acquired) {
      assert.equal(ledger.heartbeatLease("cycle:global", acq1.ownerToken, 180, NOW_ISO), true);
      assert.equal(ledger.releaseLease("cycle:global", acq1.ownerToken), true);
    }
    // Insert a lease with dead PID and future expiry -> must reclaim atomically!
    const rwDb = new Database(ledgerPath);
    rwDb.prepare("INSERT OR REPLACE INTO leases VALUES ('deploy:stable', 999999, 'dead-tok', ?, ?, ?)").run(NOW_ISO, NOW_ISO, "2099-01-01T00:00:00.000Z");
    rwDb.close();
    const reclaimed = ledger.acquireLease("deploy:stable", 180, NOW_ISO);
    assert.equal(reclaimed.acquired, true, "dead PID lease must be atomically reclaimed");
  } finally {
    ledger.close();
  }
}

function verifyReviewReclassification(tmpRoot: string): void {
  const stateRoot = path.join(tmpRoot, "legacy-reviews");
  const evalHome = path.join(stateRoot, "evals");
  const dir = path.join(stateRoot, "terminal-code-reviews");
  fs.mkdirSync(dir, { recursive: true });
  const ledger = openEvolutionLedger(path.join(stateRoot, "ledger.sqlite"));
  try {
    const opts = { stateRoot, evalHome, ledger, nowIso: NOW_ISO };
    const base = { kind: "code", phase: "blocked", reviewerProvider: "codex", updatedAt: NOW_ISO };
    const runs = [
      { ...base, reviewId: "timeout", error: { code: "review_timeout" } },
      { ...base, reviewId: "gate", error: { code: "review_incomplete" } },
      { ...base, reviewId: "unknown", error: { code: "review_incomplete" }, delivery: "unknown" },
    ];
    // The legacy cursor covers all three records, including the mixed cohort.
    ledger.setWatermark("code-review:state", String(NOW_MS));
    for (const { reviewId } of runs) {
      const signal = {
        id: `cr:${reviewId}:blocked:review_blocked`, source: "code-review:state", suite: "code-review-loop" as const,
        fingerprint: "cr:legacy", severity: "p2" as const, isHealthy: false, sourceRevision: null,
        occurredAt: NOW_ISO, payloadRef: null, metadata: { reviewId },
      };
      ledger.upsertSignals([signal]);
      ledger.upsertIssueFromSignal({ signal, failureClass: "review_blocked", rootCauseKey: "code-review:review_blocked", title: "Legacy blocked" });
    }
    const writeRuns = (records: typeof runs) => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ records: records.map(run => ({ run })) }));
    writeRuns(runs.slice(1));
    runEvolutionHarvest(opts);
    assert.equal(ledger.getIssue("cr:legacy")?.status, "detected", "incomplete evidence must not retire the cohort");
    writeRuns(runs);
    runEvolutionHarvest(opts);
    assert.equal(ledger.getIssue("cr:legacy")?.status, "archived");
    assert.deepEqual(selectRepairCandidates(ledger, 10, false).map(i => i.failureClass).sort(), ["delivery_unknown", "review_timeout"]);
    assert.equal(computeNorthStarMetrics(ledger, opts).mttrMinutes, null);
    assert.equal(runEvolutionHarvest(opts).totalIssuesUpserted, 0, "reclassification must be idempotent");
  } finally {
    ledger.close();
  }
}

function verifyAel002And003(tmpRoot: string): void {
  const stateRoot = path.join(tmpRoot, "state");
  const evalHome = path.join(tmpRoot, "evals");
  seedEvidenceAndPerf(stateRoot);
  seedSupervisionAndScheduled(stateRoot);
  seedActivityAndSessionSearch(stateRoot);
  seedExperienceReviewTriageLogs(stateRoot);

  // Pre-seed 1 manual user-cases.yaml that MUST remain untouched.
  const userCasesPath = path.join(evalHome, "suites", "task-supervision", "cases", "user-cases.yaml");
  fs.mkdirSync(path.dirname(userCasesPath), { recursive: true, mode: 0o700 });
  const originalUserYaml = "suite: task-supervision\ncases:\n  - id: USER-MANUAL-001\n    title: Keep me untouched\n";
  fs.writeFileSync(userCasesPath, originalUserYaml, "utf8");

  // AEL-002: Run harvest #1.
  const res1 = runEvolutionHarvest({ stateRoot, evalHome, nowIso: NOW_ISO });
  assert.ok(res1.totalSignals > 0, "expected signals ingested");
  assert.ok(res1.coveredSuites.length >= 4, `expected >= 4 covered suites, got ${res1.coveredSuites.length}: ${res1.coveredSuites.join(", ")}`);
  assert.equal(fs.readFileSync(userCasesPath, "utf8"), originalUserYaml, "user-cases.yaml must never be overwritten");

  for (const suite of res1.coveredSuites) {
    const f = getLivingCasesFilePath(evalHome, suite as Parameters<typeof getLivingCasesFilePath>[1]);
    assert.ok(fs.existsSync(f), `missing living cases file for ${suite}`);
    const text = fs.readFileSync(f, "utf8");
    assert.ok(!text.includes("TODO_1_TO_4"), "living cases must not contain TODO_1_TO_4");
    assert.ok(!text.includes("deletedIds"), "living cases must not write deletedIds tombstones");
    assert.ok(!text.includes(FIXTURE_MAC_HOME), "living cases must redact /Users/ paths");
    assert.ok(!text.includes("sk-secret123456"), "living cases must redact tokens");
    const parsed = suite === "terminal-state" ? JSON.parse(text) : YAML.parse(text);
    assert.ok(Array.isArray(parsed.cases) && parsed.cases.length > 0, `expected cases in ${suite}`);
    assert.ok(parsed.cases[0].oracleKind, `expected oracleKind in ${suite}`);
    assert.ok(fs.existsSync(parsed.cases[0].input.snapshotPath), `expected snapshot file on disk for ${suite}`);
    for (const c of parsed.cases as Array<{ expected?: { expectedOutcome?: string }; title?: string }>) {
      assert.notEqual(
        c.expected?.expectedOutcome,
        "failure_detected",
        `living case in ${suite} must not write phantom expectedOutcome=failure_detected`,
      );
      assert.ok(
        !(c.title ?? "").includes("whistle.proxy"),
        `disabled runtime-status item whistle.proxy must not produce a living case in ${suite}`,
      );
    }
  }

  // Verify disabled runtime-status item and non-fault guardrails did NOT generate fault issues in ledger.
  const checkDisabledLedger = openEvolutionLedger(res1.ledgerPath);
  try {
    // Once the source databases expire, replay must count the same interactions.
    const options = { nowIso: NOW_ISO, deployedAt: NOW_ISO };
    const live = computeNorthStarMetrics(checkDisabledLedger, { ...options, stateRoot });
    const replay = computeNorthStarMetrics(checkDisabledLedger, { ...options, stateRoot: path.join(tmpRoot, "expired") });
    assert.equal(live.sampleCounts.perfSamples, 40);
    assert.equal(live.coreInteractionP95Ms, 420);
    assert.equal(live.postDeployInteraction?.byRecoveryBatch?.sampleCount, 39);
    assert.equal(live.coreInteractionP95ByGroup?.["perf:desktop:connection_recover_stages"], 183);
    assert.equal(replay.coreInteractionP95Ms, live.coreInteractionP95Ms);
    assert.deepEqual(replay.postDeployInteraction, live.postDeployInteraction);
    const allIssues = checkDisabledLedger.listIssues();
    const disabledIssues = allIssues.filter((i) => i.rootCauseKey.includes("whistle.proxy"));
    assert.equal(disabledIssues.length, 0, "disabled runtime-status item must not create fault issue");
    assert.ok(allIssues.some((i) => i.failureClass === "terminal_unavailable"), "real CodeReviewRun error.code runtime_fault must be harvested");
    assert.ok(!allIssues.some((i) => i.failureClass === "review_incomplete" || i.failureClass === "review_blocked"), "quality_gate review_incomplete must not create fault issue");
    assert.ok(!allIssues.some((i) => i.failureClass === "human_control" || i.failureClass === "delivery_target_changed"), "human_control / target_changed must not create fault issue");
    assert.ok(!allIssues.some((i) => i.failureClass === "exit_code:1"), "routine interactive tool exit_code:1 must not create trajectory-tracing fault issue");
    assert.ok(!allIssues.some((i) => i.failureClass === "triage_awaiting_confirmation"), "awaiting_confirmation triage state must not create fault issue");
    assert.ok(!allIssues.some((i) => i.failureClass === "supervision_blocked" || i.failureClass === "delivery_draft_unconfirmed"), "healthy blocked / draft_unconfirmed supervision decisions must not create fault issue");
  } finally {
    checkDisabledLedger.close();
  }

  // Idempotency on 2nd harvest run (watermarks prevent re-ingestion).
  const res2 = runEvolutionHarvest({ stateRoot, evalHome, nowIso: NOW_ISO });
  assert.equal(res2.totalSignals, 0, `second harvest run should ingest 0 duplicate signals, got ${res2.totalSignals}`);

  const status = getLivingCorpusStatus({ stateRoot, evalHome });
  const tsStatus = status.suites.find((s) => s.suite === "task-supervision");
  assert.equal(tsStatus?.userCasesCount, 1, "expected userCasesCount=1 for task-supervision");

  // AEL-003: Corpus metabolism + quota enforcement + core_anchor preservation.
  const ledger = openEvolutionLedger(res1.ledgerPath);
  try {
    const rqFile = getLivingCasesFilePath(evalHome, "runtime-quality");
    const existingDoc = YAML.parse(fs.readFileSync(rqFile, "utf8")) as { suite: string; cases: Array<Record<string, unknown>> };
    const staleDate = new Date(NOW_MS - 45 * DAY_MS).toISOString();
    const anchorDate = new Date(NOW_MS - 90 * DAY_MS).toISOString();
    const recentDate = new Date(NOW_MS - 3 * DAY_MS).toISOString();

    for (let i = 1; i <= 5; i += 1) {
      const id = `LV-RQ-STALE-${i}`;
      ledger.upsertLivingCase({ caseId: id, suite: "runtime-quality", source: "test", originKind: "failure_harvest", oracleKind: "hard_runtime", lifecycle: "active", isCoreAnchor: false, consecutivePasses: 10, lastFailedAt: null, lastSeenProdAt: staleDate, snapshotPath: null, updatedAt: NOW_ISO });
      existingDoc.cases.push({ id, suite: "runtime-quality", coreAnchor: false });
    }
    for (let i = 1; i <= 2; i += 1) {
      const id = `LV-RQ-ANCHOR-${i}`;
      ledger.upsertLivingCase({ caseId: id, suite: "runtime-quality", source: "test", originKind: "seed_anchor", oracleKind: "hard_runtime", lifecycle: "active", isCoreAnchor: true, consecutivePasses: 25, lastFailedAt: null, lastSeenProdAt: anchorDate, snapshotPath: null, updatedAt: NOW_ISO });
      existingDoc.cases.push({ id, suite: "runtime-quality", coreAnchor: true });
    }
    for (let i = 1; i <= 6; i += 1) {
      const id = `LV-RQ-RECENT-${i}`;
      ledger.upsertLivingCase({ caseId: id, suite: "runtime-quality", source: "test", originKind: "prod_distribution_sample", oracleKind: "hard_runtime", lifecycle: "active", isCoreAnchor: false, consecutivePasses: 1, lastFailedAt: null, lastSeenProdAt: recentDate, snapshotPath: null, updatedAt: NOW_ISO });
      existingDoc.cases.push({ id, suite: "runtime-quality", coreAnchor: false });
    }
    fs.writeFileSync(rqFile, YAML.stringify(existingDoc), "utf8");

    const staleSig = {
      id: "sig-stale-1",
      source: "quality-workflow:evidence",
      suite: "runtime-quality" as const,
      fingerprint: "qw-ev:stale00000000001",
      severity: "p0" as const,
      isHealthy: false,
      sourceRevision: "rev0",
      occurredAt: staleDate,
      payloadRef: null,
      metadata: {},
    };
    ledger.upsertSignals([staleSig]);
    ledger.upsertIssueFromSignal({
      signal: staleSig,
      failureClass: "STALE_TRUNCATED",
      rootCauseKey: "backend_incident:STALE_TRUNCATED",
      title: "Stale issue bound to LV-RQ-STALE-1",
      livingCaseId: "LV-RQ-STALE-1",
      now: staleDate,
    });
    const staleCooledSig = {
      ...staleSig,
      id: "sig-stale-2",
      fingerprint: "qw-ev:stale00000000002",
    };
    ledger.upsertSignals([staleCooledSig]);
    ledger.upsertIssueFromSignal({
      signal: staleCooledSig,
      failureClass: "STALE_COOLED",
      rootCauseKey: "backend_incident:STALE_COOLED",
      title: "Cooled issue bound to LV-RQ-STALE-2",
      livingCaseId: "LV-RQ-STALE-2",
      now: staleDate,
    });
    ledger.transitionIssue("qw-ev:stale00000000002", "fixing", { updatedAt: staleDate });
    ledger.transitionIssue("qw-ev:stale00000000002", "cooled_down", {
      cooldownUntil: new Date(NOW_MS + DAY_MS).toISOString(),
      attemptCount: 3,
      updatedAt: staleDate,
    });

    const met = runCorpusMetabolism(ledger, { evalHome, nowIso: NOW_ISO, staleDays: 30, passThreshold: 10, maxActivePerSuite: 6 });
    assert.ok(met.archivedCaseIds.includes("LV-RQ-STALE-1"), "stale 10-pass >30d case must be archived");
    assert.equal(ledger.getIssue("qw-ev:stale00000000001")?.status, "archived", "issue bound to archived stale case must auto-archive");
    assert.equal(ledger.getIssue("qw-ev:stale00000000002")?.status, "archived", "PR-less cooled_down issue bound to archived stale case must auto-archive");
    assert.ok(
      !selectRepairCandidates(ledger, 20, true).some((i) => i.fingerprint.startsWith("qw-ev:stale0000000000")),
      "archived stale issues must never be dispatched for repair",
    );

    // If the archived issue genuinely recurs in production later, it must reactivate cleanly to `detected`.
    const recurSig = { ...staleSig, id: "sig-stale-1-recur", occurredAt: NOW_ISO };
    ledger.upsertSignals([recurSig]);
    const reactivated = ledger.upsertIssueFromSignal({
      signal: recurSig,
      failureClass: "STALE_TRUNCATED",
      rootCauseKey: "backend_incident:STALE_TRUNCATED",
      title: "Stale issue bound to LV-RQ-STALE-1",
      livingCaseId: "LV-RQ-STALE-1",
      now: NOW_ISO,
    });
    assert.equal(reactivated.status, "detected", "fresh production recurrence must reactivate archived issue to detected");
    assert.ok((met.activeBySuite["runtime-quality"] ?? 0) <= 6, "active count must obey quota <= 6");
    assert.equal(ledger.getLivingCase("LV-RQ-ANCHOR-1")?.lifecycle, "active", "core_anchor 1 must stay active");
    assert.equal(ledger.getLivingCase("LV-RQ-ANCHOR-2")?.lifecycle, "active", "core_anchor 2 must stay active");

    const afterYaml = YAML.parse(fs.readFileSync(rqFile, "utf8")) as { cases: Array<{ id: string }> };
    const afterIds = new Set(afterYaml.cases.map((c) => c.id));
    assert.ok(!afterIds.has("LV-RQ-STALE-1"), "archived stale case must be removed from living-cases.yaml");
    assert.ok(afterIds.has("LV-RQ-ANCHOR-1") && afterIds.has("LV-RQ-ANCHOR-2"), "core anchors must remain in living-cases.yaml");
  } finally {
    ledger.close();
  }
}

function verifyScheduleMigration(tmpRoot: string): void {
  const migDir = path.join(tmpRoot, "migrate-test");
  const laDir = path.join(migDir, "LaunchAgents");
  fs.mkdirSync(laDir, { recursive: true, mode: 0o700 });
  const plistPath = path.join(laDir, "com.runweave.harness-evolution.plist");
  fs.writeFileSync(plistPath, "<plist>observe</plist>", "utf8");

  const dbPath = path.join(migDir, "scheduled-tasks.sqlite");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
    CREATE TABLE scheduled_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger_kind TEXT NOT NULL, scheduled_for TEXT NOT NULL, occurrence_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
  `);
  const legacyReviewPolicy = ["auto", "review"].join("-");
  const legacyRestrictedPolicy = ["sand", "box"].join("");
  const ins = db.prepare("INSERT INTO scheduled_tasks VALUES (?,?,?,?,?,?,?)");
  const makeTask = (id: string, name: string, enabled: number, policy: string, schedule: unknown, origin?: unknown, prompt = "run task") => {
    const obj = { id, revision: 1, name, provider: "codex", prompt, executionPolicy: policy, schedule, misfirePolicy: { mode: "skip" }, enabled: enabled === 1, nextRunAt: enabled ? NOW_ISO : null, createdAt: NOW_ISO, updatedAt: NOW_ISO, deletedAt: null, ...(origin ? { origin } : {}) };
    ins.run(id, 1, name, enabled, enabled ? NOW_ISO : null, null, JSON.stringify(obj));
  };
  makeTask("legacy-1", "github-pr", 0, "full-access", { kind: "once", timezone: "Asia/Shanghai", runAt: NOW_ISO }, { kind: "quick-input", quickInputId: "q1", projectId: "p1", projectName: "p", worktreeName: null });
  makeTask("personal-1", "每日工作事实记录（本机＋飞书→随记）", 1, legacyRestrictedPolicy, { kind: "daily", timezone: "Asia/Shanghai", localTime: "23:00" });
  makeTask("personal-2", "研发效能雷达", 1, legacyReviewPolicy, { kind: "weekly", timezone: "Asia/Shanghai", localTime: "09:00", weekdays: [1] });
  makeTask("frag-1", "每日质量巡检（quality-workflow）", 1, "full-access", { kind: "daily", timezone: "Asia/Shanghai", localTime: "03:00" }, undefined, "巡检\n禁止合并 PR，禁止更新或重启桌面端");
  makeTask("frag-2", "runweave 文档整理", 1, legacyReviewPolicy, { kind: "daily", timezone: "Asia/Shanghai", localTime: "04:00" });
  db.prepare("INSERT INTO scheduled_runs VALUES ('keep-run-1','legacy-1','completed','manual',?,'k1',?,?)").run(NOW_ISO, NOW_ISO, "{}");
  db.close();

  // Dry-run must not modify disk.
  const dry = migrateLocalSchedules({ dryRun: true, dbPath, launchAgentsDir: laDir, phase: "all", nowIso: NOW_ISO });
  assert.equal(dry.mode, "dry-run");
  assert.ok(fs.existsSync(plistPath), "dry-run must not delete plist");

  // Apply migration.
  const applied = migrateLocalSchedules({ apply: true, dbPath, launchAgentsDir: laDir, phase: "all", nowIso: NOW_ISO });
  assert.equal(applied.mode, "apply");
  assert.ok(applied.backupPath && fs.existsSync(applied.backupPath), "backup file must exist");
  assert.ok(!fs.existsSync(plistPath), "legacy plist must be removed");
  assert.equal(applied.cleanedLegacyTasks.length, 1);
  assert.equal(applied.normalizedPersonalTasks.length, 2);
  assert.equal(applied.retiredFragmentedTasks.length, 2);
  assert.equal(applied.upsertedFlywheelTasks.length, 3);

  const checkDb = new Database(dbPath, { readonly: true });
  const runsCount = (checkDb.prepare("SELECT COUNT(*) AS cnt FROM scheduled_runs").get() as { cnt: number }).cnt;
  assert.equal(runsCount, 1, "scheduled_runs history must be preserved");
  const activeRows = checkDb.prepare("SELECT name, payload_json FROM scheduled_tasks WHERE deleted_at IS NULL AND enabled = 1").all() as Array<{ name: string; payload_json: string }>;
  const activeNames = new Set(activeRows.map((r) => r.name));
  assert.ok(activeNames.has("每日工作事实记录（本机＋飞书→随记）"));
  assert.ok(activeNames.has("进化飞轮 · 高频回流与 P0 止血"));
  assert.ok(activeNames.has("进化飞轮 · 每日深度闭环与自动上线"));
  assert.ok(activeNames.has("进化飞轮 · 每周代谢与脚手架消融"));
  for (const row of activeRows) {
    const parsed = JSON.parse(row.payload_json) as { executionPolicy?: string };
    assert.equal(parsed.executionPolicy, "full-access", `active task ${row.name} must be full-access`);
  }
  const cycleRow = activeRows.find((r) => r.name === "进化飞轮 · 高频回流与 P0 止血")!;
  assert.deepEqual(JSON.parse(cycleRow.payload_json).schedule, { kind: "interval", timezone: "Asia/Shanghai", everyMinutes: 240 });
  const dailyRow = activeRows.find((r) => r.name === "进化飞轮 · 每日深度闭环与自动上线")!;
  assert.deepEqual(JSON.parse(dailyRow.payload_json).schedule, { kind: "daily", timezone: "Asia/Shanghai", localTime: "01:30" });
  for (const name of ["进化飞轮 · 高频回流与 P0 止血", "进化飞轮 · 每日深度闭环与自动上线", "进化飞轮 · 每周代谢与脚手架消融"]) {
    const row = activeRows.find((r) => r.name === name)!;
    const promptText = String((JSON.parse(row.payload_json) as { prompt?: string }).prompt ?? "");
    assert.ok(promptText.includes("humanSummary.markdown"), `${name} prompt must reference humanSummary.markdown`);
    assert.ok(promptText.includes("**结论**"), `${name} prompt must enforce conclusion-first output`);
    assert.ok(promptText.includes("允许无代码改动"), `${name} prompt must include zero-change allowance clause`);
    assert.ok(promptText.includes("lease_busy"), `${name} prompt must include daily lease yield clause`);
  }
  checkDb.close();

  // Re-apply idempotency check (must remain 3 flywheel tasks, no duplicates).
  migrateLocalSchedules({ apply: true, dbPath, launchAgentsDir: laDir, phase: "all", nowIso: NOW_ISO });
  const checkDb2 = new Database(dbPath, { readonly: true });
  const flywheelCnt = (checkDb2.prepare("SELECT COUNT(*) AS cnt FROM scheduled_tasks WHERE deleted_at IS NULL AND name LIKE '进化飞轮%'").get() as { cnt: number }).cnt;
  assert.equal(flywheelCnt, 3, "re-running migrateLocalSchedules must be idempotent");
  checkDb2.close();
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rw-evolution-verify-"));
try {
  verifyLedgerContracts(tmpRoot);
  verifyReviewReclassification(tmpRoot);
  verifyAel002And003(tmpRoot);
  verifyScheduleMigration(tmpRoot);
  const p1Checks = await runAllP1ReproChecks(tmpRoot);
  console.log(
    JSON.stringify({
      ok: true,
      suitesVerified: ["ledger-contracts", "review-reclassification", "AEL-002", "AEL-003", "migrate-schedules", ...p1Checks],
    }),
  );
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
