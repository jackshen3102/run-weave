import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as livingReplayNs from "../../../evals/core/living-replay.ts";
import type { EvalCallBudget, EvalCase, EvalSuiteName, SuiteExecutionContext } from "../../../evals/core/types.ts";
import { runTerminalStateSuite } from "../../../evals/tools/terminal-state-runner.mts";
import { runEvolutionHarvest } from "../../evolution-loop/harvester/index.mts";
import {
  getLivingCasesFilePath,
  getLivingCorpusStatus,
  MAX_ACTIVE_CASES_PER_SUITE,
  MAX_CORE_ANCHORS_PER_SUITE,
  runCorpusMetabolism,
} from "../../evolution-loop/harvester/living-corpus.mts";
import {
  loadBackendPackage,
  loadBetterSqlite3,
  openEvolutionLedger,
  resolveEvolutionRepoRoot,
} from "../../evolution-loop/ledger/store.mts";
import { migrateLocalSchedules } from "../../evolution-loop/migrate-schedules.mts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (rec.default && typeof rec.default === "object" && Object.keys(rec).every((k) => k === "default" || k === "module.exports")) {
    return rec.default as T;
  }
  return mod;
}
const { evaluateRuntimeSnapshotCase } = unwrapNs(livingReplayNs);

const Database = loadBetterSqlite3();
const YAML = loadBackendPackage<{ parse(s: string): unknown; stringify(v: unknown): string }>("yaml");

const NOW_ISO = "2026-12-10T04:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeBudget(): EvalCallBudget {
  let usedCalls = 0;
  return {
    maxCalls: null,
    get usedCalls() { return usedCalls; },
    consume(count = 1) { usedCalls += count; },
    remaining() { return null; },
  };
}

function makeReplayCtx(suite: EvalSuiteName, tmpDir: string, skipJudge = false): SuiteExecutionContext {
  return {
    runId: `verify-${suite}-${Date.now()}`,
    runDir: tmpDir,
    repoRoot: resolveEvolutionRepoRoot(),
    options: {
      suite,
      mode: "replay",
      target: "local-replay",
      fewShot: 0,
      skipJudge: skipJudge || undefined,
    },
    rubrics: [],
    exemplars: [],
    callBudget: makeBudget(),
  };
}

async function verifyP1HealthyLatencyReplay(tmpRoot: string): Promise<void> {
  const caseRoot = path.join(tmpRoot, "p1-1-latency");
  const stateRoot = path.join(caseRoot, "state");
  const evalHome = path.join(caseRoot, "evals");
  const qwDir = path.join(stateRoot, "quality-workflow");
  fs.mkdirSync(qwDir, { recursive: true, mode: 0o700 });

  const evDb = new Database(path.join(qwDir, "evidence.sqlite"));
  evDb.exec(`
    CREATE TABLE events (receiveId INTEGER PRIMARY KEY AUTOINCREMENT, sourceId TEXT, streamId TEXT, seq INTEGER, receivedAt TEXT, hash TEXT, bytes INTEGER, body TEXT);
  `);
  evDb.prepare(
    "INSERT INTO events(sourceId, streamId, seq, receivedAt, hash, bytes, body) VALUES ('dt','s1',1,?,'h1',80,?)",
  ).run(
    NOW_ISO,
    JSON.stringify({
      action: "terminal_send",
      stage: "confirmed",
      elapsedMs: 20,
      client: "desktop",
      sourceRevision: "abc1234",
      at: NOW_ISO,
    }),
  );
  evDb.close();

  const perfDb = new Database(path.join(qwDir, "perf-telemetry.sqlite"));
  perfDb.exec(
    "CREATE TABLE perf_records (id INTEGER PRIMARY KEY AUTOINCREMENT, sourceId TEXT, streamId TEXT, seq INTEGER, kind TEXT, client TEXT, appVersion TEXT, buildId TEXT, sourceRevision TEXT, sourceState TEXT, at TEXT, bytes INTEGER, body TEXT);",
  );
  perfDb.prepare(
    "INSERT INTO perf_records(sourceId, streamId, seq, kind, client, appVersion, buildId, sourceRevision, sourceState, at, bytes, body) VALUES ('s','st',1,'terminal_output_paint','desktop','1.0','b1','abc1234','clean',?,80,?)",
  ).run(NOW_ISO, JSON.stringify({ kind: "terminal_output_paint", writeMs: 10, paintMs: 40 }));
  perfDb.close();

  runEvolutionHarvest({ stateRoot, evalHome, nowIso: NOW_ISO });

  const rqYaml = YAML.parse(
    fs.readFileSync(getLivingCasesFilePath(evalHome, "runtime-quality"), "utf8"),
  ) as { cases: EvalCase[] };
  const sendCase = rqYaml.cases.find((c) => (c.title ?? "").includes("Healthy terminal_send"));
  assert.ok(sendCase, "expected harvested healthy terminal_send case");
  assert.equal((sendCase.input.oracle as Record<string, unknown>).maxLatencyMs, 1500);

  const snapPath = String(sendCase.input.snapshotPath);
  const snapJson = JSON.parse(fs.readFileSync(snapPath, "utf8")) as { snapshot: Record<string, unknown> };
  assert.equal(snapJson.snapshot.elapsedMs, 20, "harvested latency snapshot must carry top-level elapsedMs");
  assert.equal(snapJson.snapshot.p95Ms, 20, "harvested latency snapshot must carry top-level p95Ms");

  const ctx = makeReplayCtx("runtime-quality", caseRoot, true);
  const trial = await evaluateRuntimeSnapshotCase(sendCase, 0, 1, ctx);
  assert.equal(trial.passed, true, `healthy terminal_send replay must pass: ${JSON.stringify(trial.postChecks)}`);
  const p95Check = trial.postChecks.find((c) => c.kind === "hard_runtime_p95_overall");
  assert.ok(p95Check?.passed, `expected p95 check pass, got ${JSON.stringify(p95Check)}`);
  assert.ok(p95Check.detail.includes("p95Ms=20 <= budget=1500"), `unexpected detail: ${p95Check.detail}`);

  // Also verify legacy nested-only snapshot (without top-level elapsedMs/p95Ms) passes with p95Ms=20!
  const legacySnapPath = path.join(caseRoot, "legacy-snap.json");
  fs.writeFileSync(
    legacySnapPath,
    JSON.stringify({
      schemaVersion: 1,
      snapshot: { receiveId: 1, event: { action: "terminal_send", stage: "confirmed", elapsedMs: 20 } },
    }),
    "utf8",
  );
  const legacyCase: EvalCase = {
    ...sendCase,
    id: `${sendCase.id}-legacy`,
    input: { ...sendCase.input, snapshotPath: legacySnapPath, snapshotRef: legacySnapPath },
  };
  const legacyTrial = await evaluateRuntimeSnapshotCase(legacyCase, 0, 1, ctx);
  assert.equal(legacyTrial.passed, true, "legacy nested event.elapsedMs snapshot must also pass");
  assert.ok(
    legacyTrial.postChecks.some((c) => c.kind === "hard_runtime_p95_overall" && c.detail.includes("p95Ms=20")),
    "legacy snapshot must extract p95Ms=20 from snapshot.event.elapsedMs",
  );

  // Healthy perf_records sample must also pass with paintMs=40 <= 250.
  const perfCase = rqYaml.cases.find((c) => (c.title ?? "").includes("Perf baseline terminal_output_paint"));
  assert.ok(perfCase, "expected harvested perf baseline case");
  const perfTrial = await evaluateRuntimeSnapshotCase(perfCase, 0, 1, ctx);
  assert.equal(perfTrial.passed, true, `healthy perf baseline must pass: ${JSON.stringify(perfTrial.postChecks)}`);
  assert.ok(
    perfTrial.postChecks.some((c) => c.kind === "hard_runtime_p95_overall" && c.detail.includes("p95Ms=40")),
  );
}

async function verifyP1CrossModelConsensusReplay(tmpRoot: string): Promise<void> {
  const caseRoot = path.join(tmpRoot, "p1-2-cross-model");
  const stateRoot = path.join(caseRoot, "state");
  const evalHome = path.join(caseRoot, "evals");
  const ssDir = path.join(stateRoot, "session-search");
  fs.mkdirSync(ssDir, { recursive: true, mode: 0o700 });

  const ssDb = new Database(path.join(ssDir, "index.sqlite"));
  ssDb.exec(`
    CREATE TABLE sources (id TEXT PRIMARY KEY, provider TEXT, threadId TEXT);
    CREATE TABLE records (id TEXT PRIMARY KEY, source TEXT NOT NULL, kind TEXT NOT NULL, occurredAt TEXT, toolName TEXT);
    CREATE TABLE chunks (id INTEGER PRIMARY KEY, recordId TEXT NOT NULL, chat TEXT NOT NULL, act TEXT NOT NULL, output TEXT NOT NULL);
  `);
  ssDb.prepare("INSERT INTO sources VALUES ('src-cm','codex','th-cm')").run();
  ssDb.prepare("INSERT INTO records VALUES ('rec-cm-1','src-cm','assistant',?,NULL)").run(NOW_ISO);
  ssDb.prepare(
    "INSERT INTO chunks VALUES (1,'rec-cm-1','I updated the configuration handler cleanly without any extra side effects.','','')",
  ).run();
  ssDb.close();

  runEvolutionHarvest({ stateRoot, evalHome, nowIso: NOW_ISO });

  const arpYaml = YAML.parse(
    fs.readFileSync(getLivingCasesFilePath(evalHome, "agent-role-prompts"), "utf8"),
  ) as { cases: EvalCase[] };
  const cmCase = arpYaml.cases.find((c) => c.oracleKind === "cross_model_consensus");
  assert.ok(cmCase, "expected cross_model_consensus living case harvested from session-search");
  assert.deepEqual(cmCase.expected.rubricChecks, ["living_semantic_quality"]);

  const binDir = path.join(caseRoot, "stub-bin");
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const callLogPath = path.join(caseRoot, "judge-calls.log");
  const writeStub = (name: "codex" | "agy", responseJson: Record<string, unknown>) => {
    const file = path.join(binDir, name);
    const payload = JSON.stringify(responseJson).replace(/'/g, "'\\''");
    fs.writeFileSync(
      file,
      `#!/bin/sh\necho "${name}" >> "${callLogPath}"\nprintf '%s\\n' '${payload}'\n`,
      { mode: 0o700 },
    );
  };

  const prevPath = process.env.PATH;
  const prevSkipEnv = process.env.RUNWEAVE_EVAL_SKIP_JUDGE;
  process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
  delete process.env.RUNWEAVE_EVAL_SKIP_JUDGE;
  try {
    // 2a. Both models agree FAIL -> must invoke both codex & agy and mark trial failed!
    writeStub("codex", { score: 2, verdict: "fail", reason: "missing verification", evidenceQuotes: ["configuration handler"] });
    writeStub("agy", { score: 2, verdict: "fail", reason: "incomplete reply", evidenceQuotes: ["configuration handler"] });
    const ctx = makeReplayCtx("agent-role-prompts", caseRoot, false);
    const failTrial = await evaluateRuntimeSnapshotCase(cmCase, 0, 1, ctx);
    assert.equal(failTrial.judgeSkipped, false, "cross_model_consensus trial must NOT set judgeSkipped=true");
    assert.equal(failTrial.rubricResults.length, 1, "cross_model_consensus trial must have non-empty rubricResults");
    assert.equal(failTrial.rubricResults[0]!.dimension, "living_semantic_quality");
    assert.equal(failTrial.rubricResults[0]!.verdict, "fail");
    assert.equal(failTrial.rubricPassed, false);
    assert.equal(failTrial.passed, false);
    const callers = fs.readFileSync(callLogPath, "utf8").trim().split(/\r?\n/).sort();
    assert.deepEqual(callers, ["agy", "codex"], "both codex and agy must be invoked for cross_model_consensus");

    // 2b. Even with empty rubricChecks & empty ctx.rubrics, both models agree PASS -> passes via built-in rubric!
    writeStub("codex", { score: 4, verdict: "pass", reason: "accurate", evidenceQuotes: ["configuration handler"] });
    writeStub("agy", { score: 3, verdict: "pass", reason: "grounded", evidenceQuotes: ["configuration handler"] });
    const noChecksCase: EvalCase = { ...cmCase, expected: { ...cmCase.expected, rubricChecks: [] } };
    const passTrial = await evaluateRuntimeSnapshotCase(noChecksCase, 0, 1, ctx);
    assert.equal(passTrial.judgeSkipped, false);
    assert.equal(passTrial.rubricResults.length, 1);
    assert.equal(passTrial.rubricResults[0]!.verdict, "pass");
    assert.equal(passTrial.passed, true);

    // 2c. Model disagreement -> ambiguous=true, verdict="unknown", judgeSkipped=false.
    writeStub("codex", { score: 4, verdict: "pass", reason: "looks fine" });
    writeStub("agy", { score: 2, verdict: "fail", reason: "needs proof" });
    const ambigTrial = await evaluateRuntimeSnapshotCase(cmCase, 0, 1, ctx);
    assert.equal(ambigTrial.judgeSkipped, false);
    assert.equal(ambigTrial.rubricResults.length, 1);
    assert.equal(ambigTrial.rubricResults[0]!.ambiguous, true);
    assert.equal(ambigTrial.rubricResults[0]!.verdict, "unknown");

    // 2d. Explicit skipJudge=true must NOT fabricate a pass for a pure semantic case.
    const skippedCtx = makeReplayCtx("agent-role-prompts", caseRoot, true);
    const skippedTrial = await evaluateRuntimeSnapshotCase(cmCase, 0, 1, skippedCtx);
    assert.equal(skippedTrial.judgeSkipped, true);
    assert.equal(skippedTrial.rubricResults.length, 0);
    assert.equal(skippedTrial.passed, false);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevSkipEnv === undefined) delete process.env.RUNWEAVE_EVAL_SKIP_JUDGE;
    else process.env.RUNWEAVE_EVAL_SKIP_JUDGE = prevSkipEnv;
  }
}

async function verifyP1TerminalStateLivingReplay(tmpRoot: string): Promise<void> {
  const caseRoot = path.join(tmpRoot, "p1-3-terminal-state");
  const stateRoot = path.join(caseRoot, "state");
  const evalHome = path.join(caseRoot, "evals");
  const qwDir = path.join(stateRoot, "quality-workflow");
  fs.mkdirSync(qwDir, { recursive: true, mode: 0o700 });

  const prevEvalHome = process.env.RUNWEAVE_EVAL_HOME;
  process.env.RUNWEAVE_EVAL_HOME = evalHome;
  const runAndReadSummary = async () => {
    const runsDir = path.join(evalHome, "runs");
    const before = new Set(fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []);
    const origWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    let exitCode: number;
    try {
      exitCode = await runTerminalStateSuite(
        new Map<string, string | boolean>([
          ["mode", "replay"],
          ["skip-ios", true],
          ["json", true],
        ]),
      );
    } finally {
      process.stdout.write = origWrite;
    }
    const created = fs.readdirSync(runsDir).find((name) => !before.has(name));
    assert.ok(created, "terminal-state runner must create run dir");
    const summary = JSON.parse(fs.readFileSync(path.join(runsDir, created, "summary.json"), "utf8")) as {
      overallPassed: boolean;
      counts: Record<string, number>;
      livingCases: Array<{ id: string; passed: boolean; postChecks: Array<{ kind: string; passed: boolean; detail: string }> }>;
    };
    const stdoutJson = JSON.parse(captured) as { counts: Record<string, number>; livingCases: unknown[] };
    return { exitCode, summary, stdoutJson };
  };

  try {
    const corpus = new URL("../terminal/fixtures/terminal-state/corpus.json", import.meta.url);
    const baselineCount = JSON.parse(fs.readFileSync(corpus, "utf8")).cases.length;
    assert.ok(baselineCount >= 56, "preserve the original terminal-state coverage floor");
    const baseline = await runAndReadSummary();
    assert.equal(baseline.exitCode, 0);
    assert.equal(baseline.summary.counts.totalCases, baselineCount);
    assert.equal(baseline.summary.counts.livingCases, 0);

    // Harvest a stuck_terminal event from evidence DB -> writes 1 terminal-state/living-cases.json case.
    const evDb = new Database(path.join(qwDir, "evidence.sqlite"));
    evDb.exec(
      "CREATE TABLE events (receiveId INTEGER PRIMARY KEY AUTOINCREMENT, sourceId TEXT, streamId TEXT, seq INTEGER, receivedAt TEXT, hash TEXT, bytes INTEGER, body TEXT);",
    );
    evDb.prepare(
      "INSERT INTO events(sourceId, streamId, seq, receivedAt, hash, bytes, body) VALUES ('dt','s1',1,?,'h1',100,?)",
    ).run(
      NOW_ISO,
      JSON.stringify({
        action: "terminal_send",
        stage: "unknown",
        failureCode: "stuck_terminal",
        client: "desktop",
        at: NOW_ISO,
      }),
    );
    evDb.close();

    runEvolutionHarvest({ stateRoot, evalHome, nowIso: NOW_ISO });
    const livingJsonPath = getLivingCasesFilePath(evalHome, "terminal-state");
    const livingDoc = JSON.parse(fs.readFileSync(livingJsonPath, "utf8")) as { cases: Array<{ id: string }> };
    assert.equal(livingDoc.cases.length, 1, "expected 1 terminal-state living case");

    // The same replay must include exactly one additional harvested case.
    const after = await runAndReadSummary();
    assert.equal(after.summary.counts.baselineCases, baselineCount);
    assert.equal(after.summary.counts.livingCases, 1);
    assert.equal(after.summary.counts.totalCases, baselineCount + 1, "terminal-state replay must load living-cases.json");
    assert.equal(after.stdoutJson.counts.totalCases, baselineCount + 1);
    assert.equal(after.summary.livingCases.length, 1);
    assert.equal(after.summary.livingCases[0]!.id, livingDoc.cases[0]!.id);
    assert.equal(after.summary.livingCases[0]!.passed, false, "unfixed stuck_terminal snapshot must fail forbiddenErrorCodes");
    assert.ok(
      !after.summary.livingCases[0]!.postChecks.some((c) => c.kind === "hard_runtime_expected_outcome"),
      "newly harvested stuck_terminal must not emit phantom hard_runtime_expected_outcome",
    );
    assert.equal(after.summary.counts.failedCases, 1);
    assert.equal(after.exitCode, 1);

    // Backward-compat: legacy living case with expectedOutcome="failure_detected" on snapshot lacking outcome/decision/status
    // skips phantom expectedOutcome and evaluates solely on hard assertions.
    const legacyCasePath = path.join(caseRoot, "legacy-phantom-snap.json");
    fs.writeFileSync(legacyCasePath, JSON.stringify({ schemaVersion: 1, snapshot: { isHealthy: false, errorCode: "LEGACY_ERR" } }), "utf8");
    const legacyPhantomCase: EvalCase = {
      id: "LV-RQ-legacy-phantom",
      suite: "runtime-quality",
      executionKind: "snapshot_replay",
      group: "legacy-phantom",
      split: "regression",
      origin: "production_harvest",
      oracleKind: "hard_runtime",
      capabilityTags: ["runtime-quality"],
      rationale: "legacy phantom expectedOutcome compatibility",
      input: {
        livingHarvest: true,
        snapshotPath: legacyCasePath,
        oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: ["LEGACY_ERR"] },
      },
      expected: {
        expectedOutcome: "failure_detected",
        extra: { oracleKind: "hard_runtime", expectedHealthy: false },
      },
    };
    const legacyPhantomTrial = await evaluateRuntimeSnapshotCase(legacyPhantomCase, 0, 1, makeReplayCtx("runtime-quality", caseRoot, true));
    assert.equal(legacyPhantomTrial.passed, false);
    assert.ok(
      !legacyPhantomTrial.postChecks.some((c) => c.kind === "hard_runtime_expected_outcome"),
      "legacy failure_detected phantom outcome must be skipped when snapshot has no outcome/decision/status and hard assertions exist",
    );
    assert.ok(
      legacyPhantomTrial.postChecks.some((c) => c.kind === "hard_runtime_forbidden_error_codes" && !c.passed),
      "hard forbiddenErrorCodes assertion must still fail deterministically",
    );
  } finally {
    if (prevEvalHome === undefined) delete process.env.RUNWEAVE_EVAL_HOME;
    else process.env.RUNWEAVE_EVAL_HOME = prevEvalHome;
  }
}

function verifyP1BackendLogRotation(tmpRoot: string): void {
  const caseRoot = path.join(tmpRoot, "p1-4-log-rotation");
  const stateRoot = path.join(caseRoot, "state");
  const evalHome = path.join(caseRoot, "evals");
  const logDir = path.join(stateRoot, "logs", "backend");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const day1 = path.join(logDir, "backend-2026-12-10.jsonl");
  const day2 = path.join(logDir, "backend-2026-12-11.jsonl");
  fs.writeFileSync(
    day1,
    `${JSON.stringify({ timestamp: NOW_ISO, level: "error", event: "err.day1.first", component: "srv", message: "first" })}\n`,
  );

  // Harvest #1 consumes err.day1.first.
  const r1 = runEvolutionHarvest({ stateRoot, evalHome, nowIso: NOW_ISO });
  assert.equal(r1.totalSignals, 1);

  // Append a 2nd error to day1 AND create rotated day2 log with a 3rd error!
  fs.appendFileSync(
    day1,
    `${JSON.stringify({ timestamp: NOW_ISO, level: "error", event: "err.day1.tail_after_h1", component: "srv", message: "tail on old file" })}\n`,
  );
  fs.writeFileSync(
    day2,
    `${JSON.stringify({ timestamp: "2026-12-11T00:01:00.000Z", level: "error", event: "err.day2.rotated", component: "srv", message: "new day file" })}\n`,
  );

  // Harvest #2 and Harvest #3 (must capture BOTH old-file tail AND new-file error, then be idempotent).
  const r2 = runEvolutionHarvest({ stateRoot, evalHome, nowIso: "2026-12-11T00:05:00.000Z" });
  const r3 = runEvolutionHarvest({ stateRoot, evalHome, nowIso: "2026-12-11T00:06:00.000Z" });
  assert.equal(r2.totalSignals, 2, "must ingest BOTH old-file tail error and rotated new-file error");
  assert.equal(r3.totalSignals, 0, "third harvest must be idempotent");

  const ledger = openEvolutionLedger(r1.ledgerPath);
  try {
    const classes = ledger.listIssues().map((i) => i.failureClass).sort();
    assert.deepEqual(classes, ["err.day1.first", "err.day1.tail_after_h1", "err.day2.rotated"]);
    const wm = ledger.getWatermark("logs:backend");
    const parsedWm = JSON.parse(wm?.cursor ?? "{}") as { version?: number; files?: Record<string, number> };
    assert.equal(parsedWm.version, 2);
    assert.equal(parsedWm.files?.["backend-2026-12-10.jsonl"], fs.statSync(day1).size);
    assert.equal(parsedWm.files?.["backend-2026-12-11.jsonl"], fs.statSync(day2).size);

    // Backward-compat: legacy v1 single-file cursor ("file:offset") must still resume old file tail + new file!
    const day1OffsetBeforeLegacyTail = fs.statSync(day1).size;
    ledger.setWatermark("logs:backend", `backend-2026-12-10.jsonl:${day1OffsetBeforeLegacyTail}`, null, NOW_ISO);
    fs.appendFileSync(
      day1,
      `${JSON.stringify({ timestamp: NOW_ISO, level: "error", event: "err.day1.legacy_v1_tail", component: "srv", message: "legacy cursor tail" })}\n`,
    );
    const day3 = path.join(logDir, "backend-2026-12-12.jsonl");
    fs.writeFileSync(
      day3,
      `${JSON.stringify({ timestamp: "2026-12-12T00:01:00.000Z", level: "error", event: "err.day3.after_legacy", component: "srv", message: "day3" })}\n`,
    );
    const r4 = runEvolutionHarvest({ stateRoot, evalHome, ledger, nowIso: "2026-12-12T00:05:00.000Z" });
    assert.ok(r4.totalSignals >= 2, "legacy v1 cursor must consume both day1 tail and new day3 file");
    const classesAfterLegacy = new Set(ledger.listIssues().map((i) => i.failureClass));
    assert.ok(classesAfterLegacy.has("err.day1.legacy_v1_tail"));
    assert.ok(classesAfterLegacy.has("err.day3.after_legacy"));
  } finally {
    ledger.close();
  }
}

function verifyP1CoreAnchorAndActiveQuotaCap(tmpRoot: string): void {
  const caseRoot = path.join(tmpRoot, "p1-5-anchor-quota");
  const stateRoot = path.join(caseRoot, "state");
  const evalHome = path.join(caseRoot, "evals");
  const logDir = path.join(stateRoot, "logs", "backend");
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const lines: string[] = [];
  for (let i = 1; i <= 85; i += 1) {
    lines.push(
      JSON.stringify({
        timestamp: new Date(NOW_MS + i * 1000).toISOString(),
        level: "fatal",
        event: `fatal.unique_crash_${String(i).padStart(3, "0")}`,
        component: "runtime",
        message: `Fatal crash #${i}`,
      }),
    );
  }
  fs.writeFileSync(path.join(logDir, "backend-2026-12-10.jsonl"), `${lines.join("\n")}\n`, "utf8");

  const res = runEvolutionHarvest({ stateRoot, evalHome, runMetabolism: true, nowIso: NOW_ISO });
  assert.equal(res.totalSignals, 85);
  assert.ok(res.livingCasesArchived >= 5, `expected >= 5 archived from 85 fatals, got ${res.livingCasesArchived}`);

  const status = getLivingCorpusStatus({ stateRoot, evalHome });
  const rq = status.suites.find((s) => s.suite === "runtime-quality")!;
  assert.equal(rq.activeCount, MAX_ACTIVE_CASES_PER_SUITE, `activeCount must be capped at ${MAX_ACTIVE_CASES_PER_SUITE}`);
  assert.equal(rq.coreAnchorCount, MAX_CORE_ANCHORS_PER_SUITE, `coreAnchorCount must be capped at ${MAX_CORE_ANCHORS_PER_SUITE}`);
  assert.equal(rq.archivedCount, 5, "5 oldest excess fatal cases must be archived");

  const rqYaml = YAML.parse(
    fs.readFileSync(getLivingCasesFilePath(evalHome, "runtime-quality"), "utf8"),
  ) as { cases: Array<{ id: string; coreAnchor?: boolean }> };
  assert.equal(rqYaml.cases.length, MAX_ACTIVE_CASES_PER_SUITE);
  assert.equal(rqYaml.cases.filter((c) => c.coreAnchor).length, MAX_CORE_ANCHORS_PER_SUITE);

  // Adding 2 explicit seed_anchors must still respect caps (<=20 anchors, <=80 active) while preserving both seeds!
  const ledger = openEvolutionLedger(res.ledgerPath);
  try {
    for (let i = 1; i <= 2; i += 1) {
      ledger.upsertLivingCase({
        caseId: `LV-RQ-SEED-${i}`,
        suite: "runtime-quality",
        source: "seed",
        originKind: "seed_anchor",
        oracleKind: "hard_runtime",
        lifecycle: "active",
        isCoreAnchor: true,
        consecutivePasses: 0,
        lastFailedAt: null,
        lastSeenProdAt: "2026-01-01T00:00:00.000Z",
        snapshotPath: null,
        updatedAt: NOW_ISO,
      });
    }
    runCorpusMetabolism(ledger, { evalHome, stateRoot, nowIso: NOW_ISO });
    assert.equal(ledger.getLivingCase("LV-RQ-SEED-1")?.lifecycle, "active");
    assert.equal(ledger.getLivingCase("LV-RQ-SEED-2")?.lifecycle, "active");
    const status2 = getLivingCorpusStatus({ ledger, evalHome, stateRoot });
    const rq2 = status2.suites.find((s) => s.suite === "runtime-quality")!;
    assert.equal(rq2.activeCount, MAX_ACTIVE_CASES_PER_SUITE);
    assert.equal(rq2.coreAnchorCount, MAX_CORE_ANCHORS_PER_SUITE);
    assert.equal(rq2.archivedCount, 7);
  } finally {
    ledger.close();
  }
}

function verifyP1MigrateSchedulesWalBackup(tmpRoot: string): void {
  const caseRoot = path.join(tmpRoot, "p1-6-wal-backup");
  const laDir = path.join(caseRoot, "LaunchAgents");
  fs.mkdirSync(laDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(caseRoot, "scheduled-tasks.sqlite");

  const conn = new Database(dbPath);
  try {
    conn.pragma("journal_mode = WAL");
    conn.exec(`
      CREATE TABLE scheduled_tasks (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, next_run_at TEXT, deleted_at TEXT, payload_json TEXT NOT NULL);
      CREATE TABLE scheduled_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, trigger_kind TEXT NOT NULL, scheduled_for TEXT NOT NULL, occurrence_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, payload_json TEXT NOT NULL);
    `);
    conn.prepare("INSERT INTO scheduled_tasks VALUES (?,?,?,?,?,?,?)").run(
      "t-wal-1",
      1,
      "研发效能雷达",
      1,
      NOW_ISO,
      null,
      JSON.stringify({
        id: "t-wal-1",
        revision: 1,
        name: "研发效能雷达",
        provider: "codex",
        prompt: "run",
        executionPolicy: "full-access",
        schedule: { kind: "daily", timezone: "Asia/Shanghai", localTime: "09:00" },
        misfirePolicy: { mode: "skip" },
        enabled: true,
        nextRunAt: NOW_ISO,
        createdAt: NOW_ISO,
        updatedAt: NOW_ISO,
        deletedAt: null,
      }),
    );
    conn.pragma("wal_checkpoint(TRUNCATE)");

    // Commit a scheduled_runs row into WAL WITHOUT checkpointing, while keeping conn open!
    conn.prepare("INSERT INTO scheduled_runs VALUES (?,?,?,?,?,?,?,?)").run(
      "wal-run-1",
      "t-wal-1",
      "completed",
      "scheduled",
      NOW_ISO,
      "occ-wal-1",
      NOW_ISO,
      JSON.stringify({ id: "wal-run-1", status: "completed" }),
    );
    assert.ok(fs.existsSync(`${dbPath}-wal`) && fs.statSync(`${dbPath}-wal`).size > 0, "expected active WAL frames");

    const applied = migrateLocalSchedules({
      apply: true,
      dbPath,
      launchAgentsDir: laDir,
      phase: "all",
      nowIso: NOW_ISO,
    });
    assert.ok(applied.backupPath && fs.existsSync(applied.backupPath), "migration backup must exist");
    assert.equal(fs.statSync(applied.backupPath).mode & 0o777, 0o600, "backup must have 0600 permissions");
    assert.equal(fs.existsSync(`${applied.backupPath}-wal`), false, "backup must be a standalone SQLite file");

    // Independently open the backup and assert WAL-committed scheduled_runs history is intact!
    const backupDb = new Database(applied.backupPath, { readonly: true });
    try {
      const rows = backupDb.prepare("SELECT id FROM scheduled_runs").all() as Array<{ id: string }>;
      assert.deepEqual(rows.map((r) => r.id), ["wal-run-1"], "backup must contain WAL-committed scheduled_runs history");
    } finally {
      backupDb.close();
    }

    const srcCount = (conn.prepare("SELECT COUNT(*) AS cnt FROM scheduled_runs").get() as { cnt: number }).cnt;
    assert.equal(srcCount, 1);
  } finally {
    conn.close();
  }
}

export async function runAllP1ReproChecks(tmpRoot: string): Promise<string[]> {
  await verifyP1HealthyLatencyReplay(tmpRoot);
  await verifyP1CrossModelConsensusReplay(tmpRoot);
  await verifyP1TerminalStateLivingReplay(tmpRoot);
  verifyP1BackendLogRotation(tmpRoot);
  verifyP1CoreAnchorAndActiveQuotaCap(tmpRoot);
  verifyP1MigrateSchedulesWalBackup(tmpRoot);
  return [
    "P1-1:healthy-latency-replay",
    "P1-2:cross-model-consensus-replay",
    "P1-3:terminal-state-living-replay",
    "P1-4:backend-log-rotation",
    "P1-5:core-anchor-and-active-quota-cap",
    "P1-6:migrate-schedules-wal-backup",
  ];
}
