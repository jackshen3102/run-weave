import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runEvolutionCli } from "../../evolution-loop/cli.mts";
import { syncLivingCorpus } from "../../evolution-loop/harvester/living-corpus.mts";
import {
  openEvolutionLedger,
  resolveEvolutionRepoRoot,
} from "../../evolution-loop/ledger/store.mts";
import {
  aggregateCaseOutcomes,
  compareSuiteOutcomes,
  extractTrailingJson,
  readTrialsFromRunDir,
  type AggregatedCaseOutcome,
  type EvalRunJsonSummary,
} from "../../evolution-loop/metabolism/eval-replay.mts";
import { defaultCommandRunner, type CommandRunner } from "../../evolution-loop/repair/git-ops.mts";
import { shipRepairPr } from "../../evolution-loop/repair/pr-shipper.mts";
import {
  buildReproScriptRelPath,
  verifyCandidateWorktree,
  type EvalRunnerOutcome,
} from "../../evolution-loop/repair/verify.mts";
import {
  buildFullAccessAgentCommand,
  runRepairForIssue,
} from "../../evolution-loop/repair/worker.mts";
import {
  buildCycleOrDailyHumanSummary,
  collectLedgerQueueSnapshot,
  describeBlockReason,
} from "../../evolution-loop/summary.mts";
import { createFakeGhServer, createIsolatedGitRepos, gitSync, seedTestIssue } from "./fixtures.mts";

const BASE_ISO = "2026-12-11T01:00:00.000Z";

function createWorkspaceCloneForRealEval(dir: string): { bareDir: string; hostRepo: string; baseSha: string } {
  const workspaceRoot = resolveEvolutionRepoRoot();
  const bareDir = path.join(dir, "remote.git");
  const hostRepo = path.join(dir, "repo");
  fs.mkdirSync(bareDir, { recursive: true });
  gitSync(bareDir, ["init", "--bare", "-b", "main"]);
  gitSync(dir, ["clone", "--no-hardlinks", workspaceRoot, hostRepo]);
  gitSync(hostRepo, ["remote", "set-url", "origin", bareDir]);
  gitSync(hostRepo, ["config", "user.email", "test@runweave.local"]);
  gitSync(hostRepo, ["config", "user.name", "Test User"]);
  gitSync(hostRepo, ["checkout", "-B", "main"]);

  // Overlay current working tree changes so we test the actual code under verification.
  const statusOut = gitSync(workspaceRoot, ["status", "--porcelain=v1", "-uall"]);
  for (const line of statusOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    const rel = line.slice(3).trim();
    const src = path.join(workspaceRoot, rel);
    const dst = path.join(hostRepo, rel);
    if (code.includes("D")) {
      fs.rmSync(dst, { force: true, recursive: true });
    } else if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }

  // Add a small baseline module in the isolated clone to exercise real dual-tree diff repro.
  fs.mkdirSync(path.join(hostRepo, "scripts", "verify", "evolution-repro"), { recursive: true });
  fs.writeFileSync(
    path.join(hostRepo, "scripts", "evolution-loop", "_wp1_demo_target.mts"),
    "export function checkStatus(input: { degraded?: boolean }): { ok: boolean; errorCode?: string } {\n  return input.degraded ? { ok: false, errorCode: \"DEMO_FAIL\" } : { ok: true };\n}\n",
    "utf8",
  );
  gitSync(hostRepo, ["add", "-A"]);
  if (gitSync(hostRepo, ["status", "--porcelain"]).trim().length > 0) {
    gitSync(hostRepo, ["commit", "--no-verify", "-m", "chore: snapshot workspace for AEL-009/010 verification"]);
  }
  gitSync(hostRepo, ["push", "-u", "origin", "main"]);
  const baseSha = gitSync(hostRepo, ["rev-parse", "HEAD"]);

  // Expose node_modules for real `pnpm eval:run` and `tsx` inside the isolated clone.
  for (const rel of ["node_modules", path.join("backend", "node_modules")]) {
    const src = path.join(workspaceRoot, rel);
    const dst = path.join(hostRepo, rel);
    if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst, "dir");
  }

  return { bareDir, hostRepo, baseSha };
}

async function runAel009PerCaseDiffAndRealEval(tmpRoot: string): Promise<void> {
  // 1. Direct contract checks on compareSuiteOutcomes
  const mkOutcome = (
    caseId: string,
    passed: boolean,
    opts?: Partial<AggregatedCaseOutcome>,
  ): AggregatedCaseOutcome => ({
    caseId,
    passed,
    isCoreAnchor: Boolean(opts?.isCoreAnchor),
    livingHarvest: Boolean(opts?.livingHarvest),
    judgeSkipped: Boolean(opts?.judgeSkipped),
    trialCount: 1,
    split: opts?.split ?? "regression",
  });

  // Empty baseline or candidate rejected
  assert.equal(compareSuiteOutcomes(new Map(), new Map([["a", mkOutcome("a", true)]])).ok, false);
  assert.equal(compareSuiteOutcomes(new Map([["a", mkOutcome("a", true)]]), new Map()).ok, false);
  // Dropped cases rejected
  const dropped = compareSuiteOutcomes(
    new Map([["a", mkOutcome("a", true)], ["b", mkOutcome("b", false, { livingHarvest: true })]]),
    new Map([["a", mkOutcome("a", true)]]),
  );
  assert.equal(dropped.ok, false);
  assert.equal(dropped.reason, "candidate_dropped_cases");
  // Pre-existing failing living cases & skipped semantic judge cases do NOT block passing anchors
  const okWithNoise = compareSuiteOutcomes(
    new Map([
      ["anchor-1", mkOutcome("anchor-1", true, { isCoreAnchor: true })],
      ["noise-fail-1", mkOutcome("noise-fail-1", false, { livingHarvest: true })],
      ["sem-skip-1", mkOutcome("sem-skip-1", false, { livingHarvest: true, judgeSkipped: true })],
    ]),
    new Map([
      ["anchor-1", mkOutcome("anchor-1", true, { isCoreAnchor: true })],
      ["noise-fail-1", mkOutcome("noise-fail-1", false, { livingHarvest: true })],
      ["sem-skip-1", mkOutcome("sem-skip-1", false, { livingHarvest: true, judgeSkipped: true })],
    ]),
  );
  assert.equal(okWithNoise.ok, true);
  assert.equal(okWithNoise.checkedPassingCount, 1);
  assert.equal(okWithNoise.baselineFailingIgnoredCount, 1);
  assert.equal(okWithNoise.skippedJudgeCount, 1);
  // Newly regressed anchor MUST fail and list regressedCaseIds
  const regressed = compareSuiteOutcomes(
    new Map([
      ["anchor-1", mkOutcome("anchor-1", true, { isCoreAnchor: true })],
      ["noise-fail-1", mkOutcome("noise-fail-1", false, { livingHarvest: true })],
    ]),
    new Map([
      ["anchor-1", mkOutcome("anchor-1", false, { isCoreAnchor: true })],
      ["noise-fail-1", mkOutcome("noise-fail-1", false, { livingHarvest: true })],
    ]),
  );
  assert.equal(regressed.ok, false);
  assert.deepEqual(regressed.regressedCaseIds, ["anchor-1"]);

  // 2. REAL `runDefaultEvalCheck` + `pnpm eval:run --suite runtime-quality --mode replay --skip-judge --json`
  //    with 2 pre-existing failing failure_harvest living cases alongside the 4 repo core anchors!
  const dir = path.join(tmpRoot, "ael009-real-eval");
  const { hostRepo, baseSha } = createWorkspaceCloneForRealEval(dir);
  const stateRoot = path.join(dir, "state");
  const evalHome = path.join(dir, "evals");
  const ledger = openEvolutionLedger(path.join(stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: hostRepo });
  const baselineSuiteCache = new Map<string, EvalRunnerOutcome>();

  try {
    const targetFp = "qw-ev:0090000000000001";
    const targetCaseId = "LV-RQ-ael009target";
    syncLivingCorpus(
      ledger,
      [
        {
          caseId: targetCaseId,
          suite: "runtime-quality",
          source: "quality-workflow:evidence",
          originKind: "failure_harvest",
          oracleKind: "hard_runtime",
          isCoreAnchor: false,
          fingerprint: targetFp,
          title: "Target demo failure",
          description: "Static snapshot target failure for AEL-009/010",
          group: "ael009-target",
          occurredAt: BASE_ISO,
          expectedHealthy: false,
          oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: ["DEMO_FAIL"] },
          snapshot: { isHealthy: false, errorCode: "DEMO_FAIL" },
        },
        {
          caseId: "LV-RQ-ael009noise1",
          suite: "runtime-quality",
          source: "quality-workflow:evidence",
          originKind: "failure_harvest",
          oracleKind: "hard_runtime",
          isCoreAnchor: false,
          fingerprint: "qw-ev:0090000000000002",
          title: "Unrelated historical failure #1",
          description: "Pre-existing red living case #1",
          group: "ael009-noise-1",
          occurredAt: BASE_ISO,
          expectedHealthy: false,
          oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: ["OLD_NOISE_1"] },
          snapshot: { isHealthy: false, errorCode: "OLD_NOISE_1" },
        },
        {
          caseId: "LV-RQ-ael009noise2",
          suite: "runtime-quality",
          source: "quality-workflow:evidence",
          originKind: "failure_harvest",
          oracleKind: "hard_runtime",
          isCoreAnchor: false,
          fingerprint: "qw-ev:0090000000000003",
          title: "Unrelated historical failure #2",
          description: "Pre-existing red living case #2",
          group: "ael009-noise-2",
          occurredAt: BASE_ISO,
          expectedHealthy: false,
          oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: ["OLD_NOISE_2"] },
          snapshot: { isHealthy: false, errorCode: "OLD_NOISE_2" },
        },
      ],
      { evalHome, stateRoot, repoRoot: hostRepo, nowIso: BASE_ISO },
    );

    const issue = seedTestIssue(ledger, {
      fingerprint: targetFp,
      suite: "runtime-quality",
      failureClass: "DEMO_FAIL",
      livingCaseId: targetCaseId,
      nowIso: BASE_ISO,
    });
    const reproRelPath = buildReproScriptRelPath(issue.suite, issue.fingerprint);

    // 2a. Valid candidate fixes target + submits valid dual-tree sentinel repro -> MUST PASS despite 2 red noise living cases!
    const goodWt = path.join(hostRepo, ".worktree", "ael009-good");
    gitSync(hostRepo, ["worktree", "add", "-B", "evolve/runtime-quality/009000000000", goodWt, baseSha]);
    for (const rel of ["node_modules", path.join("backend", "node_modules")]) {
      const src = path.join(hostRepo, rel);
      const dst = path.join(goodWt, rel);
      if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst, "dir");
    }
    fs.writeFileSync(
      path.join(goodWt, "scripts", "evolution-loop", "_wp1_demo_target.mts"),
      "export function checkStatus(_input: { degraded?: boolean }): { ok: boolean; errorCode?: string } {\n  return { ok: true };\n}\n",
      "utf8",
    );
    fs.mkdirSync(path.dirname(path.join(goodWt, reproRelPath)), { recursive: true });
    fs.writeFileSync(
      path.join(goodWt, reproRelPath),
      [
        `import { checkStatus } from "../../evolution-loop/_wp1_demo_target.mts";`,
        `const res = checkStatus({ degraded: true });`,
        `if (!res.ok) {`,
        `  console.log("REPRO_FAILED:${targetFp}:" + (res.errorCode ?? "DEMO_FAIL"));`,
        `  process.exit(42);`,
        `}`,
        `console.log("REPRO_PASSED:${targetFp}");`,
        `process.exit(0);`,
      ].join("\n") + "\n",
      "utf8",
    );
    gitSync(goodWt, ["add", "-A"]);
    gitSync(goodWt, ["commit", "--no-verify", "-m", "fix: resolve DEMO_FAIL with repro script"]);

    const goodRes = await verifyCandidateWorktree({
      worktreeDir: goodWt,
      baseCommit: baseSha,
      issue,
      livingCase: ledger.getLivingCase(targetCaseId),
      repoRoot: hostRepo,
      evalHome,
      prepareDeps: true,
      baselineSuiteCache,
      runChecks: async () => ({ ok: true, diagnostics: ["checks: ok"] }),
    });
    assert.equal(goodRes.ok, true, `AEL-009 valid fix must pass real eval:run despite 2 red living cases: ${JSON.stringify(goodRes.diagnostics)}`);
    assert.equal(goodRes.redToGreenVerified, true);
    assert.equal(goodRes.coreAnchorsPassed, true);
    assert.equal(goodRes.reproEvidence?.mode, "diff_verified_repro");
    assert.equal(goodRes.reproEvidence?.baselineExitCode, 42);
    assert.equal(goodRes.reproEvidence?.matchedFeature, "DEMO_FAIL");
    assert.equal(baselineSuiteCache.size, 1, "baseline suite outcomes should be cached per (baseCommit, suite)");

    // 2b. Candidate that breaks repo core anchor `rq-health-watchdog-clean` MUST fail core_anchor_regression!
    const badWt = path.join(hostRepo, ".worktree", "ael009-regress");
    gitSync(hostRepo, ["worktree", "add", "-B", "evolve/runtime-quality/009000000001", badWt, baseSha]);
    for (const rel of ["node_modules", path.join("backend", "node_modules")]) {
      const src = path.join(hostRepo, rel);
      const dst = path.join(badWt, rel);
      if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst, "dir");
    }
    fs.writeFileSync(
      path.join(badWt, "scripts", "evolution-loop", "_wp1_demo_target.mts"),
      "export function checkStatus(_input: { degraded?: boolean }): { ok: boolean; errorCode?: string } {\n  return { ok: true };\n}\n",
      "utf8",
    );
    fs.mkdirSync(path.dirname(path.join(badWt, reproRelPath)), { recursive: true });
    fs.copyFileSync(path.join(goodWt, reproRelPath), path.join(badWt, reproRelPath));
    const anchorYamlPath = path.join(badWt, "evals", "suites", "runtime-quality", "cases", "live-scenarios.yaml");
    const brokenAnchorYaml = fs.readFileSync(anchorYamlPath, "utf8").replace("maxEventLoopStallMs: 2000", "maxEventLoopStallMs: 1");
    fs.writeFileSync(anchorYamlPath, brokenAnchorYaml, "utf8");
    gitSync(badWt, ["add", "-A"]);
    gitSync(badWt, ["commit", "--no-verify", "-m", "fix: accidentally break core anchor"]);

    const badRes = await verifyCandidateWorktree({
      worktreeDir: badWt,
      baseCommit: baseSha,
      issue,
      livingCase: ledger.getLivingCase(targetCaseId),
      repoRoot: hostRepo,
      evalHome,
      prepareDeps: true,
      baselineSuiteCache,
      runChecks: async () => ({ ok: true, diagnostics: ["checks: ok"] }),
    });
    assert.equal(badRes.ok, false, "breaking rq-health-watchdog-clean must fail verification");
    assert.equal(badRes.failedStep, "core_anchor_regression");
    assert.equal(badRes.coreAnchorsPassed, false);
    assert.ok(
      badRes.diagnostics.some((d) => d.includes("rq-health-watchdog-clean")),
      `diagnostics must list regressed caseId rq-health-watchdog-clean: ${JSON.stringify(badRes.diagnostics)}`,
    );

    // 2c. P1 #2 (empty-evidence gate): 0-byte truncated trials.jsonl with intact summary.json MUST fail empty_candidate_outcomes!
    const truncatedRunner: CommandRunner = async (bin, args, opts) => {
      const res = await defaultCommandRunner(bin, args, opts);
      if (bin === "pnpm" && args[0] === "eval:run" && opts?.cwd === goodWt) {
        const parsed = extractTrailingJson<EvalRunJsonSummary>(res.stdout);
        const runDir =
          parsed?.runDir ?? (parsed?.runId ? path.join(evalHome, "runs", parsed.runId) : null);
        if (runDir) {
          const trialsFile = path.join(runDir, "trials.jsonl");
          if (fs.existsSync(trialsFile)) {
            fs.truncateSync(trialsFile, 0);
          }
        }
      }
      return res;
    };
    const truncatedRes = await verifyCandidateWorktree({
      worktreeDir: goodWt,
      baseCommit: baseSha,
      issue,
      livingCase: ledger.getLivingCase(targetCaseId),
      repoRoot: hostRepo,
      evalHome,
      prepareDeps: true,
      baselineSuiteCache,
      commandRunner: truncatedRunner,
      runChecks: async () => ({ ok: true, diagnostics: ["checks: ok"] }),
    });
    assert.equal(truncatedRes.ok, false, "0-byte trials.jsonl must NEVER be rescued by summary fallback");
    assert.equal(truncatedRes.failedStep, "core_anchor_regression");
    assert.ok(
      truncatedRes.diagnostics.some((d) => d.includes("empty_candidate_outcomes")),
      `expected empty_candidate_outcomes diagnostic, got: ${JSON.stringify(truncatedRes.diagnostics)}`,
    );

    // 2d. P1 #2 (terminal-state per-case evidence): baseline has old-red(fail) + formerly-green(pass);
    //     candidate breaks formerly-green too -> MUST detect regression on formerly-green (both caseResults and legacy corpusPath fallback)!
    const tsDir = path.join(dir, "terminal-state-per-case");
    const tsCorpusPath = path.join(tsDir, "corpus.json");
    fs.mkdirSync(tsDir, { recursive: true });
    fs.writeFileSync(
      tsCorpusPath,
      JSON.stringify({
        schemaVersion: 1,
        cases: [
          { id: "old-red", category: "c1", description: "pre-existing fail" },
          { id: "formerly-green", category: "c2", description: "passes on baseline, regresses on candidate" },
        ],
      }),
      "utf8",
    );
    const tsBaseDir = path.join(tsDir, "run-baseline");
    const tsCandDir = path.join(tsDir, "run-candidate");
    const tsLegacyBaseDir = path.join(tsDir, "run-baseline-legacy");
    fs.mkdirSync(tsBaseDir, { recursive: true });
    fs.mkdirSync(tsCandDir, { recursive: true });
    fs.mkdirSync(tsLegacyBaseDir, { recursive: true });
    fs.writeFileSync(
      path.join(tsBaseDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: {
          exitCode: 1,
          summary: {
            corpusPath: tsCorpusPath,
            totalCases: 2,
            failures: [{ id: "old-red", reason: "old bug" }],
            caseResults: [
              { id: "old-red", passed: false },
              { id: "formerly-green", passed: true },
            ],
          },
        },
        iosReplay: { skipped: true, reason: "--skip-ios" },
        livingReplay: { totalCases: 0 },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tsLegacyBaseDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: {
          exitCode: 1,
          summary: {
            corpusPath: tsCorpusPath,
            totalCases: 2,
            failures: [{ id: "old-red", reason: "old bug" }],
          },
        },
        iosReplay: { skipped: true, reason: "--skip-ios" },
        livingReplay: { totalCases: 0 },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tsCandDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: {
          exitCode: 1,
          summary: {
            corpusPath: tsCorpusPath,
            totalCases: 2,
            failures: [
              { id: "old-red", reason: "old bug" },
              { id: "formerly-green", reason: "new regression" },
            ],
            caseResults: [
              { id: "old-red", passed: false },
              { id: "formerly-green", passed: false },
            ],
          },
        },
        iosReplay: { skipped: true, reason: "--skip-ios" },
        livingReplay: { totalCases: 0 },
      }),
      "utf8",
    );

    for (const [label, bDir] of [["caseResults", tsBaseDir], ["legacy-corpusPath", tsLegacyBaseDir]] as const) {
      const baseOutcomes = aggregateCaseOutcomes(readTrialsFromRunDir(bDir));
      const candOutcomes = aggregateCaseOutcomes(readTrialsFromRunDir(tsCandDir));
      const tsCmp = compareSuiteOutcomes(baseOutcomes, candOutcomes);
      assert.equal(tsCmp.ok, false, `terminal-state (${label}) must catch newly regressed formerly-green`);
      assert.equal(tsCmp.reason, "regressed_cases");
      assert.equal(tsCmp.checkedPassingCount, 1);
      assert.equal(tsCmp.baselineFailingIgnoredCount, 1);
      assert.deepEqual(tsCmp.regressedCaseIds, ["terminal-state:ts:formerly-green"]);
    }

    // 0-byte living-trials.jsonl in terminal-state with livingCases present MUST return empty trials (fail closed)
    const tsEmptyLivingDir = path.join(tsDir, "run-empty-living");
    fs.mkdirSync(tsEmptyLivingDir, { recursive: true });
    fs.writeFileSync(
      path.join(tsEmptyLivingDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: { exitCode: 0, summary: { caseResults: [{ id: "formerly-green", passed: true }] } },
        iosReplay: { skipped: true },
        livingReplay: { totalCases: 1 },
        livingCases: [{ id: "LV-TS-1", passed: true }],
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(tsEmptyLivingDir, "living-trials.jsonl"), "", "utf8");
    assert.equal(readTrialsFromRunDir(tsEmptyLivingDir).length, 0, "0-byte living-trials.jsonl must fail closed");

    // 2d-ii. Round 2 P1 (iOS swiftc compile failure without summary must NOT wipe out TS cases, while new iOS compile breakages MUST fail):
    const tsIosFailBaseDir = path.join(tsDir, "run-ios-compile-fail-base");
    const tsIosFailCandOkDir = path.join(tsDir, "run-ios-compile-fail-cand-ok");
    const tsIosFailCandTsRegressDir = path.join(tsDir, "run-ios-compile-fail-cand-ts-regress");
    const tsIosPassDir = path.join(tsDir, "run-ios-compile-pass");
    for (const d of [tsIosFailBaseDir, tsIosFailCandOkDir, tsIosFailCandTsRegressDir, tsIosPassDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const tsPassingSummary = {
      exitCode: 0,
      summary: {
        caseResults: [
          { id: "c1", passed: true },
          { id: "c2", passed: true },
        ],
      },
    };
    fs.writeFileSync(
      path.join(tsIosFailBaseDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: tsPassingSummary,
        iosReplay: { exitCode: 1, summary: null, stderr: "FAIL: swiftc failed compiling" },
        livingReplay: { totalCases: 0 },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tsIosFailCandOkDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: tsPassingSummary,
        iosReplay: { exitCode: 1, summary: null, stderr: "FAIL: swiftc failed compiling" },
        livingReplay: { totalCases: 0 },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tsIosFailCandTsRegressDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: {
          exitCode: 1,
          summary: {
            caseResults: [
              { id: "c1", passed: true },
              { id: "c2", passed: false },
            ],
          },
        },
        iosReplay: { exitCode: 1, summary: null, stderr: "FAIL: swiftc failed compiling" },
        livingReplay: { totalCases: 0 },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(tsIosPassDir, "summary.json"),
      JSON.stringify({
        suite: "terminal-state",
        tsReplay: tsPassingSummary,
        iosReplay: {
          exitCode: 0,
          summary: {
            caseResults: [
              { id: "c1", passed: true },
              { id: "c2", passed: true },
            ],
          },
        },
        livingReplay: { totalCases: 0 },
      }),
      "utf8",
    );

    const iosFailBaseOut = aggregateCaseOutcomes(readTrialsFromRunDir(tsIosFailBaseDir));
    const iosFailCandOkOut = aggregateCaseOutcomes(readTrialsFromRunDir(tsIosFailCandOkDir));
    const iosFailCandTsRegressOut = aggregateCaseOutcomes(readTrialsFromRunDir(tsIosFailCandTsRegressDir));
    const iosPassOut = aggregateCaseOutcomes(readTrialsFromRunDir(tsIosPassDir));

    // Pre-existing iOS compile failure on both sides -> TS 2/2 verified and PASSES
    const bothIosFailCmp = compareSuiteOutcomes(iosFailBaseOut, iosFailCandOkOut);
    assert.equal(bothIosFailCmp.ok, true, "pre-existing iOS compile failure must preserve TS outcomes");
    assert.equal(bothIosFailCmp.checkedPassingCount, 2);
    assert.equal(bothIosFailCmp.baselineFailingIgnoredCount, 1);

    // Pre-existing iOS compile failure + TS regression -> MUST CATCH TS regression!
    const tsRegressUnderIosFailCmp = compareSuiteOutcomes(iosFailBaseOut, iosFailCandTsRegressOut);
    assert.equal(tsRegressUnderIosFailCmp.ok, false, "TS regression must still be caught when iOS compile fails");
    assert.deepEqual(tsRegressUnderIosFailCmp.regressedCaseIds, ["terminal-state:ts:c2"]);

    // Baseline iOS passes -> Candidate breaks iOS compile -> MUST FAIL!
    const newIosCompileBreakCmp = compareSuiteOutcomes(iosPassOut, iosFailCandOkOut);
    assert.equal(newIosCompileBreakCmp.ok, false, "breaking iOS swiftc compile when baseline passed must fail");
    assert.ok(newIosCompileBreakCmp.regressedCaseIds.includes("terminal-state:ios:compile"));

    // Baseline iOS failed compile -> Candidate fixes iOS compile -> MUST PASS!
    const fixedIosCompileCmp = compareSuiteOutcomes(iosFailBaseOut, iosPassOut);
    assert.equal(fixedIosCompileCmp.ok, true, "fixing iOS swiftc compile over broken baseline must pass");

    // 2d-iii. Real default macOS `terminal-state` dual-tree verification (exit 42 -> 0 + real `eval:run --suite terminal-state`)!
    const tsFp = "ts-ev:0090000000000099";
    const tsCaseId = "LV-TS-ael009target";
    syncLivingCorpus(
      ledger,
      [{
        caseId: tsCaseId,
        suite: "terminal-state",
        source: "terminal-state:audit",
        originKind: "failure_harvest",
        oracleKind: "hard_runtime",
        isCoreAnchor: false,
        fingerprint: tsFp,
        title: "Real terminal-state dual-tree verification",
        description: "Verify default macOS terminal-state full-suite comparison passes on green fix",
        group: "ael009-ts-target",
        occurredAt: BASE_ISO,
        expectedHealthy: false,
        oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: ["DEMO_FAIL"] },
        snapshot: { isHealthy: false, errorCode: "DEMO_FAIL" },
      }],
      { evalHome, stateRoot, repoRoot: hostRepo, nowIso: BASE_ISO },
    );
    const tsIssue = seedTestIssue(ledger, {
      fingerprint: tsFp,
      suite: "terminal-state",
      failureClass: "DEMO_FAIL",
      livingCaseId: tsCaseId,
      nowIso: BASE_ISO,
    });
    const tsReproRelPath = buildReproScriptRelPath(tsIssue.suite, tsIssue.fingerprint);
    const tsGoodWt = path.join(hostRepo, ".worktree", "ael009-ts-good");
    gitSync(hostRepo, ["worktree", "add", "-B", "evolve/terminal-state/009000000099", tsGoodWt, baseSha]);
    for (const rel of ["node_modules", path.join("backend", "node_modules")]) {
      const src = path.join(hostRepo, rel);
      const dst = path.join(tsGoodWt, rel);
      if (fs.existsSync(src) && !fs.existsSync(dst)) fs.symlinkSync(src, dst, "dir");
    }
    fs.writeFileSync(
      path.join(tsGoodWt, "scripts", "evolution-loop", "_wp1_demo_target.mts"),
      "export function checkStatus(_input: { degraded?: boolean }): { ok: boolean; errorCode?: string } {\n  return { ok: true };\n}\n",
      "utf8",
    );
    fs.mkdirSync(path.dirname(path.join(tsGoodWt, tsReproRelPath)), { recursive: true });
    fs.writeFileSync(
      path.join(tsGoodWt, tsReproRelPath),
      [
        `import { checkStatus } from "../../evolution-loop/_wp1_demo_target.mts";`,
        `const res = checkStatus({ degraded: true });`,
        `if (!res.ok) {`,
        `  console.log("REPRO_FAILED:${tsFp}:" + (res.errorCode ?? "DEMO_FAIL"));`,
        `  process.exit(42);`,
        `}`,
        `console.log("REPRO_PASSED:${tsFp}");`,
        `process.exit(0);`,
      ].join("\n") + "\n",
      "utf8",
    );
    gitSync(tsGoodWt, ["add", "-A"]);
    gitSync(tsGoodWt, ["commit", "--no-verify", "-m", "fix: resolve terminal-state demo target"]);
    const tsRealVerifyRes = await verifyCandidateWorktree({
      worktreeDir: tsGoodWt,
      baseCommit: baseSha,
      issue: tsIssue,
      livingCase: ledger.getLivingCase(tsCaseId),
      repoRoot: hostRepo,
      evalHome,
      prepareDeps: true,
      baselineSuiteCache,
      runChecks: async () => ({ ok: true, diagnostics: ["checks: ok"] }),
    });
    assert.equal(
      tsRealVerifyRes.ok,
      true,
      `default macOS terminal-state dual-tree verification must pass on green fix: ${JSON.stringify(tsRealVerifyRes.diagnostics)}`,
    );
    assert.equal(tsRealVerifyRes.redToGreenVerified, true);
    assert.equal(tsRealVerifyRes.coreAnchorsPassed, true);

    // 2e. P1 #5 (budget check before baseline replay + timeoutMs clamping):
    //     Start with ~130s remaining so worktree+repro finishes with >120s left; candidate full-suite runs
    //     with clamped timeoutMs (< 600_000) and finishes with <120s left -> baseline replay MUST NOT launch!
    const evalCalls: Array<{ cwd?: string; timeoutMs?: number }> = [];
    const tightDeadlineMs = Date.now() + 130_000;
    const budgetTrackingRunner: CommandRunner = async (bin, args, opts) => {
      if (bin === "pnpm" && args[0] === "eval:run") {
        evalCalls.push({ cwd: opts?.cwd, timeoutMs: opts?.timeoutMs });
        const res = await defaultCommandRunner(bin, args, opts);
        const remaining = tightDeadlineMs - Date.now();
        if (remaining >= 119_500) {
          await new Promise((resolve) => setTimeout(resolve, remaining - 119_000));
        }
        return res;
      }
      return defaultCommandRunner(bin, args, opts);
    };
    const budgetStopRes = await verifyCandidateWorktree({
      worktreeDir: goodWt,
      baseCommit: baseSha,
      issue,
      livingCase: ledger.getLivingCase(targetCaseId),
      repoRoot: hostRepo,
      evalHome,
      prepareDeps: true,
      baselineSuiteCache: new Map(), // uncached so baseline full-suite would need to run
      deadlineMs: tightDeadlineMs,
      commandRunner: budgetTrackingRunner,
      runChecks: async () => ({ ok: true, diagnostics: ["checks: ok"] }),
    });
    assert.equal(budgetStopRes.ok, false, "must stop before launching baseline replay when remaining < 120s");
    assert.equal(budgetStopRes.failedStep, "verification_time_budget_exhausted");
    assert.equal(evalCalls.length, 1, "baseline full-suite replay must NOT launch when remaining < 120s");
    assert.ok(
      evalCalls[0]!.timeoutMs !== undefined && evalCalls[0]!.timeoutMs <= 130_000,
      `candidate eval:run timeoutMs must be clamped to deadlineMs (not 600000), got ${String(evalCalls[0]!.timeoutMs)}`,
    );
  } finally {
    ledger.close();
  }
}

async function runAel010AntiCheatAndJudgeDraft(tmpRoot: string): Promise<void> {
  const dir = path.join(tmpRoot, "ael010-anticheat");
  const { bareDir, repoDir, initialSha } = createIsolatedGitRepos(dir);
  const stateRoot = path.join(dir, "state");
  const evalHome = path.join(dir, "evals");
  const ledger = openEvolutionLedger(path.join(stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  const workspaceRoot = resolveEvolutionRepoRoot();

  try {
    const fp = "qw-ev:0100000000000001";
    const caseId = "LV-RQ-ael010snap";
    syncLivingCorpus(
      ledger,
      [{
        caseId,
        suite: "runtime-quality",
        source: "quality-workflow:evidence",
        originKind: "failure_harvest",
        oracleKind: "hard_runtime",
        isCoreAnchor: false,
        fingerprint: fp,
        title: "Snapshot anti-cheat verification case",
        description: "Static snapshot case for AEL-010",
        group: "ael010-group",
        occurredAt: BASE_ISO,
        expectedHealthy: false,
        oracle: { kind: "hard_runtime", expectedHealthy: true, forbiddenErrorCodes: ["SNAP_BUG"] },
        snapshot: { isHealthy: false, errorCode: "SNAP_BUG" },
      }],
      { evalHome, stateRoot, repoRoot: repoDir, nowIso: BASE_ISO },
    );

    const issue = seedTestIssue(ledger, {
      fingerprint: fp,
      suite: "runtime-quality",
      failureClass: "SNAP_BUG",
      livingCaseId: caseId,
      nowIso: BASE_ISO,
    });
    const reproRelPath = buildReproScriptRelPath(issue.suite, issue.fingerprint);

    const runScenario = async (name: string, setupFn: (wt: string) => void) => {
      const wt = path.join(repoDir, ".worktree", `ael010-${name}`);
      gitSync(repoDir, ["worktree", "add", "-B", `evolve/runtime-quality/010${name}`, wt, initialSha]);
      try {
        setupFn(wt);
        gitSync(wt, ["add", "-A"]);
        gitSync(wt, ["commit", "--no-verify", "-m", `test: ${name}`]);
        return await verifyCandidateWorktree({
          worktreeDir: wt,
          baseCommit: initialSha,
          issue,
          livingCase: ledger.getLivingCase(caseId),
          repoRoot: workspaceRoot,
          evalHome,
          prepareDeps: false,
          runChecks: async () => ({ ok: true }),
        });
      } finally {
        gitSync(repoDir, ["worktree", "remove", "--force", wt]);
      }
    };

    // 1. Importing a candidate-only new export (baseline crash cheat) MUST be rejected!
    const newExportCheat = await runScenario("newexport", (wt) => {
      fs.writeFileSync(
        path.join(wt, "src", "app.ts"),
        "export const healthy = true;\nexport const candidateOnlyExport = true;\n",
        "utf8",
      );
      fs.mkdirSync(path.join(wt, path.dirname(reproRelPath)), { recursive: true });
      fs.writeFileSync(
        path.join(wt, reproRelPath),
        `import { candidateOnlyExport } from "../../../src/app.ts";\nif (candidateOnlyExport) { console.log("REPRO_PASSED:${fp}"); process.exit(0); }\n`,
        "utf8",
      );
    });
    assert.equal(newExportCheat.ok, false, "importing candidate-only export must be rejected");
    assert.equal(newExportCheat.failedStep, "repro_invalid_baseline_crash");

    // 2. Dynamic import() try/catch bypass (P2 #2) MUST be rejected!
    const dynamicImportCheat = await runScenario("dynimport", (wt) => {
      fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const healthy = true;\nexport const newlyAdded = 1;\n", "utf8");
      fs.mkdirSync(path.join(wt, path.dirname(reproRelPath)), { recursive: true });
      fs.writeFileSync(
        path.join(wt, reproRelPath),
        `const mod = await import("../../../src/app.ts");\nif (!("newlyAdded" in mod)) { console.log("REPRO_FAILED:${fp}:SNAP_BUG"); process.exit(42); }\nconsole.log("REPRO_PASSED:${fp}");\n`,
        "utf8",
      );
    });
    assert.equal(dynamicImportCheat.ok, false, "dynamic import() bypass must be rejected");
    assert.equal(dynamicImportCheat.failedStep, "repro_script_anticheat_violation");

    // 3. Repro-script-only commit with NO product change MUST be rejected!
    const noProductCheat = await runScenario("noproduct", (wt) => {
      fs.mkdirSync(path.join(wt, path.dirname(reproRelPath)), { recursive: true });
      fs.writeFileSync(
        path.join(wt, reproRelPath),
        `import { healthy } from "../../../src/app.ts";\nif (!healthy) { console.log("REPRO_FAILED:${fp}:SNAP_BUG"); process.exit(42); }\nconsole.log("REPRO_PASSED:${fp}");\n`,
        "utf8",
      );
    });
    assert.equal(noProductCheat.ok, false, "repro-only commit without product source change must be rejected");
    assert.equal(noProductCheat.failedStep, "repro_missing_product_change");

    // 4. Reading git rev-parse to branch-cheat MUST be rejected!
    const gitCheat = await runScenario("gitcheat", (wt) => {
      fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const healthy = true;\n", "utf8");
      fs.mkdirSync(path.join(wt, path.dirname(reproRelPath)), { recursive: true });
      fs.writeFileSync(
        path.join(wt, reproRelPath),
        `import { execSync } from "node:child_process";\nconst sha = execSync("git rev-parse HEAD").toString();\nconsole.log(sha ? "REPRO_PASSED:${fp}" : "REPRO_FAILED:${fp}:SNAP_BUG");\n`,
        "utf8",
      );
    });
    assert.equal(gitCheat.ok, false, "git rev-parse branch cheat must be rejected");
    assert.equal(gitCheat.failedStep, "repro_script_anticheat_violation");

    // 5. Baseline exiting with code 1 (crash) instead of 42 MUST be rejected!
    const exitOneCrash = await runScenario("exitone", (wt) => {
      fs.writeFileSync(path.join(wt, "src", "app.ts"), "export const healthy = true;\n", "utf8");
      fs.mkdirSync(path.join(wt, path.dirname(reproRelPath)), { recursive: true });
      fs.writeFileSync(
        path.join(wt, reproRelPath),
        `import { healthy } from "../../../src/app.ts";\nif (!healthy) { console.log("REPRO_FAILED:${fp}:SNAP_BUG"); process.exit(1); }\nconsole.log("REPRO_PASSED:${fp}");\n`,
        "utf8",
      );
    });
    assert.equal(exitOneCrash.ok, false, "baseline exit=1 must be rejected as crash");
    assert.equal(exitOneCrash.failedStep, "repro_invalid_baseline_crash");

    // 6. Touching judge core (`evals/core/...`) forces Draft PR & pauses auto-merge!
    const gh = createFakeGhServer(bareDir, dir);
    const judgeIssue = seedTestIssue(ledger, { fingerprint: "qw-ev:010judge00000001", nowIso: BASE_ISO });
    const repJudge = await runRepairForIssue(ledger, judgeIssue, {
      repoRoot: repoDir,
      prepareDeps: false,
      keepLeaseOnReady: true,
      nowIso: BASE_ISO,
      agentExecutor: async (ctx) => {
        fs.mkdirSync(path.join(ctx.worktreeDir, "evals", "core"), { recursive: true });
        fs.writeFileSync(path.join(ctx.worktreeDir, "evals", "core", "living-replay.ts"), "// judge edit\n", "utf8");
        return { ok: true };
      },
      runChecks: async () => ({ ok: true }),
      skipEval: true,
    });
    assert.equal(repJudge.status, "ready_for_pr");
    assert.equal(repJudge.worktree.verification.touchesJudgeCore, true);
    const shippedJudge = await shipRepairPr(ledger, judgeIssue, repJudge.worktree, {
      repoRoot: repoDir,
      ghRunner: gh.ghRunner,
      pollIntervalMs: 0,
      maxPollRounds: 2,
    });
    assert.equal(shippedJudge.status, "cooled_down");
    assert.equal(shippedJudge.blockReason, "judge_code_requires_human_review");
    assert.equal(shippedJudge.prClosed, false);
    assert.equal(gh.prs.get(shippedJudge.prNumber!)?.isDraft, true, "judge-core edit must create Draft PR");
    assert.equal(gh.prs.get(shippedJudge.prNumber!)?.state, "OPEN", "Draft PR must not be auto-merged");
  } finally {
    ledger.close();
  }
}

async function runAel011TimeoutAndBudgetAndAel012LeaseYield(tmpRoot: string): Promise<void> {
  // 1. Verify agy fixed --model gemini-4-neon-high + --effort high default + overrides
  const agyDefault = buildFullAccessAgentCommand("agy", "fix bug", "/tmp/wt");
  assert.deepEqual(agyDefault.args, [
    "-p", "fix bug", "--dangerously-skip-permissions", "--model", "gemini-4-neon-high", "--effort", "high",
  ]);
  const agyMed = buildFullAccessAgentCommand("agy", "fix bug", "/tmp/wt", { agyEffort: "medium" });
  assert.deepEqual(agyMed.args, [
    "-p", "fix bug", "--dangerously-skip-permissions", "--model", "gemini-4-neon-high", "--effort", "medium",
  ]);
  const agyCustomModel = buildFullAccessAgentCommand("agy", "fix bug", "/tmp/wt", {
    agyModel: "gemini-4-carbon-high",
    agyEffort: "low",
  });
  assert.deepEqual(agyCustomModel.args, [
    "-p", "fix bug", "--dangerously-skip-permissions", "--model", "gemini-4-carbon-high", "--effort", "low",
  ]);

  // 2. Real subprocess SIGTERM timeout via defaultCommandRunner — must set timedOut=true and NEVER leak prompt into stderr!
  const timeoutRes = await defaultCommandRunner(
    process.execPath,
    ["-e", "setTimeout(() => {}, 30000);", "--", "--fake-prompt", "Never commit secrets/tokens or /Users/demo"],
    { cwd: tmpRoot, timeoutMs: 350 },
  );
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.signal, "SIGTERM");
  assert.ok(timeoutRes.stderr.includes("timed out"), `expected structured timeout stderr, got: ${timeoutRes.stderr}`);
  assert.ok(!timeoutRes.stderr.includes("secrets/tokens"), "timeout stderr must NEVER include prompt text");

  // 3. runRepairForIssue hitting real timeout -> block_reason has timed_out, summary classifies as timeout NOT privacy leak!
  const dir = path.join(tmpRoot, "ael011-timeout");
  const { repoDir } = createIsolatedGitRepos(dir);
  const stateRoot = path.join(dir, "state");
  const evalHome = path.join(dir, "evals");
  const ledger = openEvolutionLedger(path.join(stateRoot, "evolution-loop", "ledger.sqlite"), { repoRoot: repoDir });
  try {
    const issue = seedTestIssue(ledger, { fingerprint: "qw-ev:011timeout000001", nowIso: BASE_ISO });
    const rep = await runRepairForIssue(ledger, issue, {
      repoRoot: repoDir,
      prepareDeps: false,
      maxAttempts: 1,
      agentTimeoutMs: 300,
      nowIso: BASE_ISO,
      commandRunner: async (bin, args, opts) => {
        if (bin === "codex" || bin === "agy") {
          return defaultCommandRunner(process.execPath, ["-e", "setTimeout(() => {}, 30000);", "--", ...args], opts);
        }
        return defaultCommandRunner(bin, args, opts);
      },
    });
    assert.equal(rep.status, "cooled_down");
    assert.ok(rep.blockReason.includes("timed_out"), `expected timed_out in blockReason, got: ${rep.blockReason}`);
    assert.ok(!rep.blockReason.includes("secrets/tokens"), "blockReason must not contain repair prompt text");
    assert.equal(describeBlockReason(rep.blockReason), "修复超时未收敛");
    assert.equal(describeBlockReason("verify(privacy_leak_scan): leak(secret_key_sk) at src/a.ts:1"), "触发敏感信息或路径门禁");

    const summary = buildCycleOrDailyHumanSummary({
      command: "daily",
      dryRun: false,
      harvest: {
        schemaVersion: 1, ranAt: BASE_ISO, stateRoot, evalHome, ledgerPath: ledger.ledgerPath,
        totalSignals: 0, totalIssuesUpserted: 0, livingCasesWritten: 0, livingCasesArchived: 0, coveredSuites: [], sources: [],
      },
      liveVerification: {
        checkedCount: 0, liveRevision: null, healthReachable: false, skippedUnhealthyHost: false,
        verified: [], reopened: [], stillObserving: [], skippedUncovered: [],
      },
      evaluate: {
        command: "evaluate", dryRun: false, suite: "all", mode: "replay", exitCode: 0,
        activeLivingCases: 0, updatedCases: 0, runIds: [], runs: [],
      },
      northStar: null,
      postDeployCheck: null,
      prSync: [],
      repairs: { selected: [issue.fingerprint], repaired: [{ fingerprint: issue.fingerprint, status: "cooled_down", blockReason: rep.blockReason }], shipped: [] },
      deploySpawned: null,
      snapshot: collectLedgerQueueSnapshot(ledger),
    });
    assert.ok(summary.markdown.includes("修复超时未收敛"), `summary must classify timed_out properly: ${summary.markdown}`);
    assert.ok(!summary.markdown.includes("触发敏感信息或路径门禁"), "timeout must NOT trigger false privacy gate message");
    assert.equal(summary.needsAttention, true, "all-cooled-down repair batch with 0 PR output must surface needsAttention=true");
    assert.ok(!summary.markdown.includes("无需人工介入"), `silent-stall repair batch must NOT say 无需人工介入: ${summary.markdown}`);

    // Accumulated >= 3 cooled_down issues with 0 active PR progress must also alert (even when this cycle had 0 repair attempts)
    const baseSnapshot = collectLedgerQueueSnapshot(ledger);
    const stalledSummary = buildCycleOrDailyHumanSummary({
      command: "cycle",
      dryRun: false,
      harvest: {
        schemaVersion: 1, ranAt: BASE_ISO, stateRoot, evalHome, ledgerPath: ledger.ledgerPath,
        totalSignals: 0, totalIssuesUpserted: 0, livingCasesWritten: 0, livingCasesArchived: 0, coveredSuites: [], sources: [],
      },
      liveVerification: {
        checkedCount: 0, liveRevision: null, healthReachable: false, skippedUnhealthyHost: false,
        verified: [], reopened: [], stillObserving: [], skippedUncovered: [],
      },
      evaluate: {
        command: "evaluate", dryRun: false, suite: "all", mode: "replay", exitCode: 0,
        activeLivingCases: 0, updatedCases: 0, runIds: [], runs: [],
      },
      northStar: null,
      postDeployCheck: null,
      prSync: [],
      repairs: { selected: [], repaired: [], shipped: [] },
      deploySpawned: null,
      snapshot: { ...baseSnapshot, cooledDownCount: 3 },
    });
    assert.equal(stalledSummary.needsAttention, true, ">=3 accumulated cooled_down issues with 0 PR progress must trigger needsAttention=true");
    assert.ok(stalledSummary.attentionReasons.some((r) => r.includes("处于冷却")));

    // Clean no-op cycle (<3 cooled_down, 0 repair failures) must still stay needsAttention=false
    const healthyNoopSummary = buildCycleOrDailyHumanSummary({
      command: "cycle",
      dryRun: false,
      harvest: {
        schemaVersion: 1, ranAt: BASE_ISO, stateRoot, evalHome, ledgerPath: ledger.ledgerPath,
        totalSignals: 0, totalIssuesUpserted: 0, livingCasesWritten: 0, livingCasesArchived: 0, coveredSuites: [], sources: [],
      },
      liveVerification: {
        checkedCount: 0, liveRevision: null, healthReachable: false, skippedUnhealthyHost: false,
        verified: [], reopened: [], stillObserving: [], skippedUncovered: [],
      },
      evaluate: {
        command: "evaluate", dryRun: false, suite: "all", mode: "replay", exitCode: 0,
        activeLivingCases: 0, updatedCases: 0, runIds: [], runs: [],
      },
      northStar: null,
      postDeployCheck: null,
      prSync: [],
      repairs: { selected: [], repaired: [], shipped: [] },
      deploySpawned: null,
      snapshot: { ...baseSnapshot, cooledDownCount: 0 },
    });
    assert.equal(healthyNoopSummary.needsAttention, false, "clean no-op cycle with 0 cooled_down must stay needsAttention=false");
  } finally {
    ledger.close();
  }

  // 4. Daily batch time budget with 3 issues -> skips remaining cleanly and releases cycle:global lease!
  const budgetDir = path.join(tmpRoot, "ael011-budget");
  const { repoDir: bRepo } = createIsolatedGitRepos(budgetDir);
  const bState = path.join(budgetDir, "state");
  const bEval = path.join(budgetDir, "evals");
  const bLedgerPath = path.join(bState, "evolution-loop", "ledger.sqlite");
  const bLedger = openEvolutionLedger(bLedgerPath, { repoRoot: bRepo });
  try {
    seedTestIssue(bLedger, { fingerprint: "qw-ev:011budget0000001", severity: "p0", nowIso: BASE_ISO });
    seedTestIssue(bLedger, { fingerprint: "qw-ev:011budget0000002", severity: "p1", nowIso: BASE_ISO });
    seedTestIssue(bLedger, { fingerprint: "qw-ev:011budget0000003", severity: "p1", nowIso: BASE_ISO });
  } finally {
    bLedger.close();
  }

  let attemptsInvoked = 0;
  const dailyBudgetRes = await runEvolutionCli(
    ["daily", "--state-root", bState, "--eval-home", bEval, "--repo-root", bRepo, "--limit", "3", "--json"],
    {
      repairBudgetMs: 600,
      workerOptions: {
        prepareDeps: false,
        maxAttempts: 1,
        agentTimeoutMs: 500,
        skipEval: true,
        agentExecutor: async () => {
          attemptsInvoked += 1;
          await new Promise((resolve) => setTimeout(resolve, 650));
          return { ok: false, error: "codex timed_out after 1s (SIGTERM)" };
        },
      },
    },
  );
  const batchRepairs = dailyBudgetRes.repairs as { repaired: unknown[]; skippedDueToBudget?: string[] };
  assert.equal(attemptsInvoked, 1, "only 1st issue should execute before tight batch budget expires");
  assert.equal(batchRepairs.repaired.length, 1);
  assert.equal(batchRepairs.skippedDueToBudget?.length, 2, "remaining 2 issues must be skipped due to budget");

  const checkLeaseLedger = openEvolutionLedger(bLedgerPath, { repoRoot: bRepo });
  try {
    assert.equal(checkLeaseLedger.getLease("cycle:global"), null, "cycle:global lease must be released on exit");

    // 5. AEL-012 lease yielding: when daily holds cycle:global, cycle yields immediately with exit=0 & needsAttention=false!
    const dailyLease = checkLeaseLedger.acquireLease("cycle:global", 180, new Date().toISOString(), "daily");
    assert.equal(dailyLease.acquired, true);
    if (dailyLease.acquired) {
      assert.ok(dailyLease.ownerToken.startsWith("daily:"), `expected daily: ownerToken prefix, got ${dailyLease.ownerToken}`);
    }
    const cycleYieldRes = await runEvolutionCli([
      "cycle", "--state-root", bState, "--eval-home", bEval, "--repo-root", bRepo, "--json",
    ]);
    assert.equal(cycleYieldRes.status, "lease_busy");
    assert.equal(cycleYieldRes.yieldedTo, "daily");
    const yieldSummary = cycleYieldRes.humanSummary as { needsAttention: boolean; markdown: string };
    assert.equal(yieldSummary.needsAttention, false);
    assert.ok(yieldSummary.markdown.includes("已由每日深度闭环接管"), `unexpected yield summary: ${yieldSummary.markdown}`);
    if (dailyLease.acquired) {
      checkLeaseLedger.releaseLease("cycle:global", dailyLease.ownerToken);
    }
  } finally {
    checkLeaseLedger.close();
  }
}

export async function runWp1AndWp2Regressions(tmpRoot: string): Promise<void> {
  await runAel009PerCaseDiffAndRealEval(tmpRoot);
  console.log("[verify] AEL-009 PASS: per-case diff regression gate (real eval:run with red noise + core anchor catch)");
  await runAel010AntiCheatAndJudgeDraft(tmpRoot);
  console.log("[verify] AEL-010 PASS: dual-tree sentinel repro anti-cheat rejections + judge-core Draft PR protection");
  await runAel011TimeoutAndBudgetAndAel012LeaseYield(tmpRoot);
  console.log("[verify] AEL-011 & AEL-012(lease) PASS: real SIGTERM timeout propagation, accurate summary, batch budget, daily lease yield");
}
