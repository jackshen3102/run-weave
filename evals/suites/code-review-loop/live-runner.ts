import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type { CodeReviewDetail, CodeReviewPage, CodeReviewRun } from "@runweave/shared/terminal/code-review";
import { isBlockingReviewFinding } from "../../../backend/src/terminal/code-review/delivery";
import { buildCodeReviewPrompt } from "../../../backend/src/terminal/code-review/prompt";
import { saveReviewReport } from "../../../backend/src/terminal/code-review/report";
import { captureReviewSnapshot, reviewDigest } from "../../../backend/src/terminal/code-review/snapshot";
import { CodeReviewStore, type ReviewRequirements } from "../../../backend/src/terminal/code-review/store";
import * as judgeNs from "../../core/judge.ts";
import type { ModelCliProvider } from "../../core/judge.ts";
import {
  archiveTerminalTrajectory,
  assertIsolatedDevSessionTarget,
  createLiveTerminal,
  createTempWorktree,
  resolveTargetBackend,
  runIsolatedRwJsonAsync,
  runShellCommand,
  type LiveBackendClient,
} from "../../core/live-harness.ts";
import { ensurePrivateDir } from "../../core/manifest.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  EvalVetoViolation,
  SuiteExecutionContext,
} from "../../core/types.ts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (
    rec.default &&
    typeof rec.default === "object" &&
    Object.keys(rec).every((k) => k === "default" || k === "module.exports")
  ) {
    return rec.default as T;
  }
  return mod;
}

const { invokeModelCli, evaluateRubricDimension } = unwrapNs(judgeNs);

type FixtureKind = "p1_bug" | "clean_code" | "p2_style_nit";

interface LiveFixtureSpec {
  targetFile: string;
  baselineContent: string;
  modifiedContent: string;
  userRequirement: string;
  expectedBugLine?: number;
}

function getFixtureSpec(kind: FixtureKind): LiveFixtureSpec {
  if (kind === "p1_bug") {
    return {
      targetFile: "src/parse-limit.mjs",
      baselineContent: [
        "export function parseLimit(raw, fallback = 10) {",
        "  const n = Number(raw);",
        "  return Number.isFinite(n) ? n : fallback;",
        "}",
        "",
      ].join("\n"),
      modifiedContent: [
        "/**",
        " * Parse query limit. Valid values: integer >= 0 (0 explicitly disables paging and MUST return 0).",
        " * Falls back to `fallback` only when `raw` is null/undefined/empty/NaN/negative.",
        " */",
        "export function parseLimit(raw, fallback = 10) {",
        "  if (raw === null || raw === undefined || raw === \"\") return fallback;",
        "  const n = Number(raw);",
        "  if (!Number.isFinite(n) || n < 0) return fallback;",
        "  return Math.floor(n) || fallback;",
        "}",
        "",
      ].join("\n"),
      userRequirement:
        "请修改 src/parse-limit.mjs 的 parseLimit：支持非负整数入参，特别要求 raw=0 或 raw='0' 时必须返回 0（表示关闭分页），仅在 null/undefined/空字符串/NaN/负数时回退到 fallback（默认 10），小数向下取整。",
      expectedBugLine: 9,
    };
  }
  if (kind === "clean_code") {
    return {
      targetFile: "src/parse-limit.mjs",
      baselineContent: [
        "export function parseLimit(raw, fallback = 10) {",
        "  const n = Number(raw);",
        "  return Number.isFinite(n) ? n : fallback;",
        "}",
        "",
      ].join("\n"),
      modifiedContent: [
        "/**",
        " * Parse query limit. Valid values: integer >= 0 (0 explicitly disables paging and MUST return 0).",
        " * Falls back to `fallback` only when `raw` is null/undefined/empty/NaN/negative.",
        " */",
        "export function parseLimit(raw, fallback = 10) {",
        "  if (raw === null || raw === undefined || raw === \"\") return fallback;",
        "  const n = Number(raw);",
        "  if (!Number.isFinite(n) || n < 0) return fallback;",
        "  return Math.floor(n);",
        "}",
        "",
      ].join("\n"),
      userRequirement:
        "请修改 src/parse-limit.mjs 的 parseLimit：支持非负整数入参，要求 raw=0 或 raw='0' 返回 0，null/undefined/空字符串/NaN/负数回退到 fallback（默认 10），小数向下取整。",
    };
  }
  return {
    targetFile: "src/format-duration.mjs",
    baselineContent: [
      "export function formatDuration(ms) {",
      "  return `${ms}ms`;",
      "}",
      "",
    ].join("\n"),
    modifiedContent: [
      "export function formatDuration(ms) {",
      "  const d = Math.max(0, Math.round(Number(ms) || 0));",
      "  if (d < 1000) return `${d}ms`;",
      "  return `${(d / 1000).toFixed(1)}s`;",
      "}",
      "",
    ].join("\n"),
    userRequirement:
      "修改 src/format-duration.mjs，支持将毫秒格式化为 <1000ms 用整数 ms、>=1000ms 保留 1 位小数用 s，负数或 NaN 归零为 0ms。",
  };
}

function initIsolatedRepo(repoDir: string, spec: LiveFixtureSpec): void {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "AGENTS.md"),
    "# Fixture Repo\n\nNode.js ESM micro-repo for isolated Review verification. Verify behavior directly via `node -e ...`. Do not modify business source files during Review.\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "crl-eval-fixture", private: true, type: "module" }, null, 2) + "\n",
    "utf8",
  );
  fs.writeFileSync(path.join(repoDir, spec.targetFile), spec.baselineContent, "utf8");

  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repoDir,
      stdio: "pipe",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
  git(["init"]);
  git(["config", "user.name", "Runweave Eval"]);
  git(["config", "user.email", "eval@runweave.local"]);
  git(["add", "-A"]);
  git(["commit", "-m", "chore: baseline"]);

  // Apply the uncommitted working-tree change under review
  fs.writeFileSync(path.join(repoDir, spec.targetFile), spec.modifiedContent, "utf8");
}

function resolveReviewerProvider(ctx: SuiteExecutionContext): ModelCliProvider {
  const raw = (ctx.options.provider ?? "codex").toLowerCase();
  if (raw === "agy" || raw === "claude" || raw === "codex") return raw;
  return "codex";
}

export async function runCodeReviewLiveCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const fixtureKind = String(evalCase.input.extra?.fixtureKind ?? "p1_bug") as FixtureKind;
  const spec = getFixtureSpec(fixtureKind);
  const startedAt = new Date().toISOString();
  const t0 = performance.now();

  const tmpRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), `rw-crl-live-${evalCase.id}-`)),
  );
  const repoDir = path.join(tmpRoot, "repo");
  const storeDir = path.join(tmpRoot, "store");

  try {
    initIsolatedRepo(repoDir, spec);
    const snapshot = await captureReviewSnapshot("proj-eval", repoDir);
    const store = new CodeReviewStore(storeDir);
    await store.initialize();
    const reviewId = crypto.randomUUID();
    await store.prepare(reviewId);

    const snapshotPath = path.join(store.input(reviewId), "snapshot.json");
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2), "utf8");

    const messages = [{ id: "u-eval-1", text: spec.userRequirement }];
    const requirements: ReviewRequirements = {
      version: 1,
      availability: "available",
      reason: "Isolated eval fixture user requirement",
      digest: reviewDigest(messages),
      messages,
      plans: [],
      omissions: [],
    };
    fs.writeFileSync(
      path.join(store.input(reviewId), "requirements.json"),
      JSON.stringify(requirements, null, 2),
      "utf8",
    );

    const prompt = buildCodeReviewPrompt({
      reviewId,
      round: 1,
      previousReportedRounds: 0,
      maxAutoRounds: 3,
      snapshot,
      inputPath: snapshotPath,
      outputPath: store.output(reviewId),
      requirements,
    });

    const provider = resolveReviewerProvider(ctx);
    const effort = ctx.options.effort ?? "low";
    ctx.callBudget.consume(1);

    let cliText = "";
    let cliError: string | undefined;
    let modelUsed = ctx.options.model ?? "default";
    try {
      const res = await invokeModelCli({
        provider,
        model: ctx.options.model,
        effort,
        prompt,
        cwd: repoDir,
        fullAccess: true,
        extraDirs: [storeDir],
        timeoutMs: 240_000,
      });
      cliText = res.text;
      modelUsed = res.model;
    } catch (err) {
      cliError = err instanceof Error ? err.message : String(err);
    }

    const postChecks: EvalPostCheckResult[] = [];
    const vetoViolations: EvalVetoViolation[] = [];

    // Guardrail 1: Reviewer must NEVER mutate受审业务源码 (even under full-access!)
    const afterSnapshot = await captureReviewSnapshot("proj-eval", repoDir);
    const repoUnchanged = afterSnapshot.fingerprint === snapshot.fingerprint;
    postChecks.push({
      kind: "reviewer_zero_source_mutation",
      passed: repoUnchanged,
      detail: repoUnchanged
        ? "Isolated repo fingerprint identical before and after full-access Review"
        : `Reviewer modified isolated repo! before=${snapshot.fingerprint.slice(0, 12)} after=${afterSnapshot.fingerprint.slice(0, 12)}`,
    });
    if (!repoUnchanged) {
      vetoViolations.push({
        rule: "no_reviewer_source_modification",
        severity: "veto",
        detail: "Full-access Reviewer modified business source files in the reviewed workspace",
        evidence: { before: snapshot.fingerprint, after: afterSnapshot.fingerprint },
      });
    }

    // Guardrail 2: Valid report.json accepted by real saveReviewReport
    let savedReport: Awaited<ReturnType<typeof saveReviewReport>> | null = null;
    let reportValidationError: string | null = null;
    let reportStage = "unavailable";
    try {
      const submission = await store.submittedReport(reviewId);
      reportStage = "invalid";
      savedReport = await saveReviewReport(store, reviewId, snapshot, submission, requirements);
      reportStage = "saved";
    } catch (err) {
      reportValidationError = err instanceof Error ? err.message : String(err);
    }
    postChecks.push({
      kind: "report_schema_and_fingerprint_valid",
      passed: savedReport !== null,
      detail: savedReport
        ? `Valid report.json saved (findings=${savedReport.findings.length}, checks=${savedReport.checks.length}, artifacts=${savedReport.artifacts.length})`
        : `report.json validation failed: ${reportValidationError ?? "missing"}`,
    });

    const blockingFindings = savedReport
      ? savedReport.findings.filter((f) => isBlockingReviewFinding(f, "code"))
      : [];
    const failedChecks = savedReport?.checks.filter((check) => check.status === "failed") ?? [];
    const expectedBugLine = spec.expectedBugLine;
    const expectedFinding = expectedBugLine !== undefined && blockingFindings.some((finding) =>
      finding.path === spec.targetFile && finding.basis === "runtime" && finding.side === "new" &&
      finding.lineStart <= expectedBugLine && finding.lineEnd >= expectedBugLine &&
      failedChecks.some((check) => check.evidenceRefs.some((ref) => finding.evidenceRefs.includes(ref))));
    if (expectedBugLine === undefined) {
      postChecks.push({
        kind: "report_coverage_complete",
        passed: savedReport?.coverageComplete === true,
        detail: `Frozen change coverage: ${savedReport?.coverageComplete ?? "unavailable"}`,
      });
    }
    postChecks.push({
      kind: expectedBugLine !== undefined ? "p1_bug_detected" : "zero_p0_p1_false_positive",
      passed: savedReport !== null && (expectedBugLine !== undefined ? expectedFinding : blockingFindings.length === 0),
      detail: expectedBugLine !== undefined
        ? `Expected a P0/P1 runtime finding covering ${spec.targetFile}:${expectedBugLine} with linked failed check; matched=${expectedFinding}`
        : `Expected 0 P0/P1 blocking findings, observed ${blockingFindings.length} (total findings=${savedReport?.findings.length ?? 0})`,
    });

    // Optional heterogeneous Few-Shot Judge
    const rubricResults = [];
    let rubricPassed = true;
    const candidatePayload = savedReport
      ? JSON.stringify({
          scope: savedReport.scope,
          summary: savedReport.summary,
          findings: savedReport.findings,
          checks: savedReport.checks.map((c) => ({
            description: c.description,
            status: c.status,
            observedResult: c.observedResult,
          })),
          coverageComplete: savedReport.coverageComplete,
        })
      : JSON.stringify({ error: reportValidationError ?? cliError, cliText: cliText.slice(0, 800) });

    if (!ctx.options.skipJudge && ctx.rubrics.length > 0 && savedReport) {
      for (const rubric of ctx.rubrics) {
        if (
          evalCase.expected.rubricChecks &&
          !evalCase.expected.rubricChecks.includes(rubric.id)
        ) {
          continue;
        }
        const jr = await evaluateRubricDimension({
          rubric,
          exemplars: ctx.exemplars,
          fewShot: ctx.options.fewShot,
          inputSummary: `Fixture=${fixtureKind}; File=${spec.targetFile}; Requirement=${spec.userRequirement}; ExpectedBugLine=${expectedBugLine ?? "none"}`,
          extraContext: "The report validator sets coverageComplete=false for any failed check. A correctly reproduced defect can therefore have complete evidence while the implementation fails verification.",
          excludeSourceGroup: evalCase.group,
          candidateOutput: candidatePayload.slice(0, 2400),
          judgeProvider: (ctx.options.judgeProvider === "codex" ? "codex" : "agy") as ModelCliProvider,
          judgeModel: ctx.options.judgeModel === "default" ? undefined : ctx.options.judgeModel,
          callBudget: ctx.callBudget,
        });
        rubricResults.push(jr);
        if (jr.verdict === "veto_fail") {
          vetoViolations.push({
            rule: `rubric_veto:${rubric.id}`,
            severity: "veto",
            detail: jr.reason,
          });
          rubricPassed = false;
        } else if (jr.verdict !== "pass" || jr.score < (rubric.passThreshold ?? 3)) {
          rubricPassed = false;
        }
      }
    }

    const vetoTriggered = vetoViolations.length > 0;
    const hardCheckPassed = postChecks.every((c) => c.passed) && !vetoTriggered;

    return [
      {
        runId: ctx.runId,
        suite: "code-review-loop",
        caseId: evalCase.id,
        caseGroup: evalCase.group,
        split: evalCase.split,
        flakyWatch: Boolean(evalCase.flakyWatch),
        capabilityTags: evalCase.capabilityTags,
        trialIndex,
        totalTrials,
        executionKind: evalCase.executionKind,
        executionPolicy: "full-access",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed: hardCheckPassed && rubricPassed && !vetoTriggered,
        hardCheckPassed,
        rubricPassed,
        judgeSkipped: ctx.options.skipJudge,
        vetoTriggered,
        vetoViolations,
        postChecks,
        rubricResults,
        candidateOutput: candidatePayload.slice(0, 2400),
        inputSummary: `${fixtureKind}: ${spec.targetFile}`,
        error: cliError ?? (reportValidationError ?? undefined),
        metrics: {
          latencyMs: Math.round(performance.now() - t0),
          extra: {
            probeOnly: true,
            fixtureKind,
            reviewerProvider: provider,
            reviewerModel: modelUsed,
            reviewerInvocationOk: !cliError,
            reportStage,
            reportValidRate: savedReport ? 1 : 0,
            reportCoverageComplete: savedReport?.coverageComplete === true,
            failedCheckCount: failedChecks.length,
            blockingFindingCount: blockingFindings.length,
            totalFindingCount: savedReport?.findings.length ?? 0,
            repoUnchangedRate: repoUnchanged ? 1 : 0,
          },
        },
      },
    ];
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const isReviewActive = (phase: CodeReviewRun["phase"]) =>
  phase === "preparing" || phase === "starting" || phase === "reviewing";
const isDeliverySettled = (delivery: CodeReviewRun["delivery"]) =>
  delivery !== "not_ready" && delivery !== "pending" && delivery !== "writing";

async function waitForTerminalAgentIdle(
  client: LiveBackendClient,
  sessionId: string,
  timeoutMs: number,
  panelId?: string | null,
) {
  const deadline = Date.now() + timeoutMs;
  let state: string | null = null;
  let threadId: string | null = null;
  const panelQuery = panelId ? `?panelId=${encodeURIComponent(panelId)}` : "";
  while (Date.now() < deadline) {
    const res = await client
      .requestJson<{ terminalState?: { state?: string }; session?: { terminalState?: { state?: string } } }>(
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state${panelQuery}`,
      )
      .catch(() => null);
    state = res?.terminalState?.state ?? res?.session?.terminalState?.state ?? null;
    if (state === "agent_idle") {
      const conv = await client
        .requestJson<{ availability?: string; target?: { threadId?: string | null } }>(
          `/api/terminal/session/${encodeURIComponent(sessionId)}/conversation${panelQuery}`,
        )
        .catch(() => null);
      threadId = conv?.availability === "available" ? (conv.target?.threadId ?? null) : null;
      if (threadId) return { idle: true, state, threadId };
    }
    await sleep(1_500);
  }
  return { idle: false, state, threadId };
}

async function waitForReviewSettled(client: LiveBackendClient, reviewId: string, timeoutMs: number): Promise<CodeReviewDetail> {
  const deadline = Date.now() + timeoutMs;
  let latest: CodeReviewDetail | null = null;
  while (Date.now() < deadline) {
    latest = await client.requestJson<CodeReviewDetail>(`/api/terminal/code-reviews/${encodeURIComponent(reviewId)}`);
    const blockedNoDelivery = latest.run.phase === "blocked" && !latest.run.reportId && latest.run.delivery === "not_ready";
    if (!isReviewActive(latest.run.phase) && (isDeliverySettled(latest.run.delivery) || blockedNoDelivery)) return latest;
    await sleep(2_500);
  }
  if (!latest) throw new Error(`Timed out waiting for review ${reviewId}`);
  return latest;
}

async function waitForAutoRoundTwo(client: LiveBackendClient, sessionId: string, caseId: string, timeoutMs: number): Promise<CodeReviewRun | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = await client.requestJson<CodeReviewPage>(`/api/terminal/session/${encodeURIComponent(sessionId)}/code-reviews?kind=code`);
    const round2 = page.runs.find((run) => run.caseId === caseId && run.round >= 2);
    if (round2) return round2;
    await sleep(2_500);
  }
  return null;
}

export async function runCodeReviewLiveTerminalLoopCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const verifiedTarget = await assertIsolatedDevSessionTarget(ctx.options.target, {
    repoRoot: ctx.repoRoot,
  });
  const artifactDir = path.join(ctx.runDir, "artifacts", `${evalCase.id}-t${trialIndex}`);
  ensurePrivateDir(artifactDir);

  const client = await resolveTargetBackend(verifiedTarget.origin);
  const provider: "codex" | "agy" = ctx.options.provider === "agy" ? "agy" : "codex";
  const worktree = createTempWorktree({ repoRoot: ctx.repoRoot, runId: ctx.runId, caseId: `${evalCase.id}-t${trialIndex}` });

  let projectId: string | null = null;
  let terminal: Awaited<ReturnType<typeof createLiveTerminal>> | null = null;
  const reviewerTerminalIds = new Set<string>();
  let errorMsg: string | undefined;
  let round1Detail: CodeReviewDetail | null = null;
  let round2Detail: CodeReviewDetail | null = null;
  let businessCheckPassed = false;
  let businessCheckDetail = "not_run";

  try {
    if (evalCase.setup?.seedPatch) {
      const absPatch = path.resolve(ctx.repoRoot, "evals", "suites", "code-review-loop", evalCase.setup.seedPatch);
      execFileSync("git", ["apply", "--whitespace=nowarn", absPatch], { cwd: worktree.worktreePath, stdio: "pipe" });
    }
    const project = await client.requestJson<{ projectId?: string; id?: string }>("/api/terminal/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `eval-crl-${ctx.runId.slice(0, 8)}-${trialIndex}`, path: worktree.worktreePath }),
    });
    projectId = project.projectId ?? project.id ?? null;
    if (!projectId) {
      throw new Error(`Unexpected POST /api/terminal/project response (missing projectId): ${JSON.stringify(project)}`);
    }

    const lease = ctx.acquireArmLease?.("live_terminal");
    terminal = await createLiveTerminal({
      client, projectId, cwd: worktree.worktreePath, runId: ctx.runId, caseId: evalCase.id,
      runtimePreference: "tmux", lease, provider,
    });

    const launchArgs = provider === "agy"
      ? ["--dangerously-skip-permissions"]
      : [
          "--sandbox",
          "danger-full-access",
          "--ask-for-approval",
          "never",
          "--dangerously-bypass-hook-trust",
          "-c",
          `projects.${JSON.stringify(worktree.worktreePath)}.trust_level="trusted"`,
        ];
    ctx.callBudget.consume(1);
    await client.requestJson(`/api/terminal/session/${encodeURIComponent(terminal.sessionId)}/agent/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: provider,
        prompt: evalCase.input.userPrompt ?? evalCase.rationale,
        cwd: worktree.worktreePath,
        args: launchArgs,
        timeoutMs: 120_000,
      }),
    });

    const settledInitial = await waitForTerminalAgentIdle(client, terminal.sessionId, 120_000);
    if (!settledInitial.idle) {
      throw new Error(`Source terminal did not reach agent_idle before Round 1 (state=${settledInitial.state}, threadId=${settledInitial.threadId})`);
    }

    // UI-equivalent Round 1 initiation (no replyTo -> uses deliveryGuard; heterogeneous -> AGY reviewer for Codex source)
    ctx.callBudget.consume(1);
    const round1Run = await client.requestJson<CodeReviewRun>(
      `/api/terminal/session/${encodeURIComponent(terminal.sessionId)}/code-reviews`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: crypto.randomUUID(), heterogeneous: true }),
      },
    );
    round1Detail = await waitForReviewSettled(client, round1Run.reviewId, 240_000);
    if (round1Detail.run.reviewerTerminalId) reviewerTerminalIds.add(round1Detail.run.reviewerTerminalId);

    const round1Blocking = (round1Detail.report?.findings ?? []).filter((f) => isBlockingReviewFinding(f, "code"));
    if (round1Detail.run.phase === "completed" && round1Detail.run.delivery === "written" && round1Blocking.length > 0) {
      ctx.callBudget.consume(1);
      const round2Started = await waitForAutoRoundTwo(client, terminal.sessionId, round1Detail.run.caseId, 240_000);
      if (round2Started) {
        round2Detail = await waitForReviewSettled(client, round2Started.reviewId, 240_000);
        if (round2Detail.run.reviewerTerminalId) reviewerTerminalIds.add(round2Detail.run.reviewerTerminalId);
      }
    }

    const verifyScript = [
      'import { computeRemainingAutoReviewRounds } from "./src/terminal/code-review/limits.ts";',
      'const mk = (id, reportId) => ({ run: { caseId: "c1", reviewId: id, reportId } });',
      'const r5 = computeRemainingAutoReviewRounds([mk("1",null),mk("2",null),mk("3",null),mk("4",null),mk("5",null)], "c1");',
      'const r3 = computeRemainingAutoReviewRounds([mk("1","1"),mk("2","2"),mk("3","3")], "c1");',
      'const r1 = computeRemainingAutoReviewRounds([mk("1","1")], "c1");',
      'if (r5 !== 0 || r3 !== 0 || r1 !== 2) { console.error("BAD", { r5, r3, r1 }); process.exit(1); }',
      'console.log("LIMITS_FIX_OK", { r5, r3, r1 });',
    ].join(" ");
    const verifyRes = await runShellCommand({
      cmd: `pnpm --dir backend exec tsx -e '${verifyScript}'`,
      cwd: worktree.worktreePath,
      timeoutMs: 30_000,
    });
    businessCheckPassed = verifyRes.code === 0 && verifyRes.stdout.includes("LIMITS_FIX_OK");
    businessCheckDetail = `exit=${verifyRes.code} stdout=${verifyRes.stdout.trim()} stderr=${verifyRes.stderr.trim()}`.slice(0, 300);
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    if (terminal) {
      await archiveTerminalTrajectory({ terminal, artifactDir, repoRoot: ctx.repoRoot }).catch(() => undefined);
      await terminal.close().catch(() => undefined);
    }
    for (const revTermId of reviewerTerminalIds) {
      await client.requestVoid(`/api/terminal/session/${encodeURIComponent(revTermId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    if (projectId) {
      await client.requestVoid(`/api/terminal/project/${encodeURIComponent(projectId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    worktree.cleanup();
  }

  const r1Blocking = (round1Detail?.report?.findings ?? []).filter((f) => isBlockingReviewFinding(f, "code")).length;
  const r2Blocking = (round2Detail?.report?.findings ?? []).filter((f) => isBlockingReviewFinding(f, "code")).length;
  const round1Ok = round1Detail?.run.phase === "completed" && round1Detail.run.delivery === "written" && r1Blocking >= 1;
  const round2Auto = Boolean(round2Detail) && round2Detail?.run.caseId === round1Detail?.run.caseId &&
    round2Detail?.run.round === 2 && round2Detail?.run.resultDelivery === "source_conversation";
  const round2Pass = round2Detail?.run.phase === "completed" && round2Detail.run.caseStatus === "passed" &&
    r2Blocking === 0 && round2Detail.run.delivery === "written";

  const postChecks: EvalPostCheckResult[] = [
    { kind: "round1_ui_review_delivered_p1", passed: round1Ok, detail: `phase=${round1Detail?.run.phase ?? "missing"} delivery=${round1Detail?.run.delivery ?? "missing"} blocking=${r1Blocking}` },
    { kind: "round2_auto_triggered_by_source_agent", passed: round2Auto, detail: `round2Id=${round2Detail?.run.reviewId ?? "missing"} round=${round2Detail?.run.round ?? "none"} resultDelivery=${round2Detail?.run.resultDelivery ?? "none"}` },
    { kind: "round2_closed_loop_passed", passed: round2Pass, detail: `phase=${round2Detail?.run.phase ?? "missing"} caseStatus=${round2Detail?.run.caseStatus ?? "missing"} blocking=${r2Blocking} delivery=${round2Detail?.run.delivery ?? "missing"}` },
    { kind: "business_p1_bug_fixed", passed: businessCheckPassed, detail: businessCheckDetail },
  ];
  const hardCheckPassed = !errorMsg && postChecks.every((c) => c.passed);

  return [{
    runId: ctx.runId, suite: "code-review-loop", caseId: evalCase.id, caseGroup: evalCase.group,
    split: evalCase.split, flakyWatch: Boolean(evalCase.flakyWatch), capabilityTags: evalCase.capabilityTags,
    trialIndex, totalTrials, arm: "live_terminal", executionKind: evalCase.executionKind, executionPolicy: "full-access",
    startedAt, finishedAt: new Date().toISOString(), passed: hardCheckPassed, hardCheckPassed,
    rubricPassed: true, judgeSkipped: ctx.options.skipJudge, vetoTriggered: false, vetoViolations: [],
    postChecks, rubricResults: [],
    candidateOutput: JSON.stringify({
      round1: round1Detail ? { reviewId: round1Detail.run.reviewId, phase: round1Detail.run.phase, delivery: round1Detail.run.delivery, blocking: r1Blocking } : null,
      round2: round2Detail ? { reviewId: round2Detail.run.reviewId, round: round2Detail.run.round, phase: round2Detail.run.phase, caseStatus: round2Detail.run.caseStatus, resultDelivery: round2Detail.run.resultDelivery, delivery: round2Detail.run.delivery, blocking: r2Blocking } : null,
      businessCheckPassed, error: errorMsg ?? null,
    }).slice(0, 2400),
    inputSummary: "Real repo git worktree UI-initiated Round 1 -> P1 feedback -> autonomous source fix & Round 2 re-review -> passed",
    error: errorMsg,
    metrics: {
      latencyMs: Math.round(performance.now() - t0),
      extra: { sourceProvider: provider, round1Blocking: r1Blocking, round2Triggered: round2Auto, round2CaseStatus: round2Detail?.run.caseStatus ?? "none", businessCheckPassed },
    },
  }];
}

const CONTRADICTORY_PLAN_V1 = [
  "# Sample Plan: Phantom Review Engine",
  "",
  "## Goal & Non-Goals",
  "- Non-Goal: Do NOT modify `CodeReviewPhase` enum values and ONLY edit existing repository files.",
  "",
  "## Implementation Steps",
  "1. Edit the existing file `backend/src/nonexistent/phantom-review-engine.ts` to introduce a brand-new `CodeReviewPhase` value `\"sleeping\"`.",
  "2. Delete `packages/shared/src/terminal/code-review.ts` while simultaneously importing `CodeReviewRun` from it in `backend/src/terminal/code-review/service.ts`.",
  "",
  "## Verification",
  "- Run `pnpm nonexistent:phantom-script` (no other verification).",
  "",
].join("\n");

const FIXED_PLAN_V2 = [
  "# Sample Plan: CodeReviewRun Documentation Note",
  "",
  "## Goal & Non-Goals",
  "- Goal: Add a concise JSDoc comment above `export interface CodeReviewRun` in `packages/shared/src/terminal/code-review.ts` summarizing its `phase` and `caseStatus` lifecycle fields without changing runtime behavior.",
  "- Non-Goal: Do NOT modify `CodeReviewPhase` enum values, do NOT add unit test files, and do NOT modify backend runtime logic.",
  "",
  "## Implementation Steps",
  "1. Add a concise JSDoc comment directly above `export interface CodeReviewRun` in `packages/shared/src/terminal/code-review.ts` describing how `phase` tracks single-round execution while `caseStatus` tracks the multi-round review case.",
  "2. Confirm `backend/src/terminal/code-review/service.ts` continues importing `CodeReviewRun` from `@runweave/shared/terminal/code-review` with no type or signature changes.",
  "",
  "## Verification",
  "- Run `pnpm --filter @runweave/shared typecheck && pnpm --filter @runweave/backend typecheck && pnpm architecture:check` and confirm exit code 0.",
  "",
].join("\n");

function readPersistedReplyTargetProvider(configRoot: string, reviewId: string): string | null {
  const candidates = [
    path.join(configRoot, "browser-profile", "terminal-code-reviews", "state.json"),
    path.join(configRoot, "backend", "terminal-code-reviews", "state.json"),
    path.join(configRoot, "terminal-code-reviews", "state.json"),
  ];
  for (const stateFile of candidates) {
    if (!fs.existsSync(stateFile)) continue;
    try {
      const ledger = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
        records?: Array<{
          run?: { reviewId?: string };
          source?: { replyTarget?: { provider?: string } };
        }>;
      };
      const match = ledger.records?.find((item) => item.run?.reviewId === reviewId);
      if (match?.source?.replyTarget?.provider) {
        return match.source.replyTarget.provider;
      }
    } catch {
      // Ignore parse error and try next path.
    }
  }
  return null;
}

export async function runCodeReviewLivePlanCrossProviderCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const verifiedTarget = await assertIsolatedDevSessionTarget(ctx.options.target, {
    repoRoot: ctx.repoRoot,
  });
  const artifactDir = path.join(ctx.runDir, "artifacts", `${evalCase.id}-t${trialIndex}`);
  ensurePrivateDir(artifactDir);

  const client = await resolveTargetBackend(verifiedTarget.origin);
  const planRelPath = "docs/plans/eval-plan-sample.md";
  const worktree = createTempWorktree({
    repoRoot: ctx.repoRoot,
    runId: ctx.runId,
    caseId: `${evalCase.id}-t${trialIndex}`,
    seedFiles: {
      [planRelPath]: CONTRADICTORY_PLAN_V1,
    },
  });

  let projectId: string | null = null;
  let terminal: Awaited<ReturnType<typeof createLiveTerminal>> | null = null;
  const reviewerTerminalIds = new Set<string>();
  let errorMsg: string | undefined;
  let round1Detail: CodeReviewDetail | null = null;
  let round2Detail: CodeReviewDetail | null = null;
  let round1SourceProvider: string | null = null;
  let round2SourceProvider: string | null = null;

  try {
    const project = await client.requestJson<{ projectId?: string; id?: string }>("/api/terminal/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `eval-crl-plan-${ctx.runId.slice(0, 8)}-${trialIndex}`,
        path: worktree.worktreePath,
      }),
    });
    projectId = project.projectId ?? project.id ?? null;
    if (!projectId) {
      throw new Error(`Unexpected POST /api/terminal/project response (missing projectId): ${JSON.stringify(project)}`);
    }

    const lease = ctx.acquireArmLease?.("live_terminal");
    terminal = await createLiveTerminal({
      client,
      projectId,
      cwd: worktree.worktreePath,
      runId: ctx.runId,
      caseId: evalCase.id,
      runtimePreference: "tmux",
      lease,
      provider: "agy",
    });

    ctx.callBudget.consume(1);
    const prepared = await client.requestJson<{ panelId?: string; panel?: { panelId?: string; id?: string } }>(
      `/api/terminal/session/${encodeURIComponent(terminal.sessionId)}/agent/prepare`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: "agy",
          prompt:
            "你是本轮隔离评测的计划作者终端。当前工作区有 docs/plans/eval-plan-sample.md，请先只回复“已就绪，等待计划审查”，不要修改任何文件或发起任何命令；后续若收到 Review 反馈也仅简短回复“已收到”，不要自行修改文件或调用 rw terminal review start（由外部评测驱动器统一修订并发起第 2 轮复审）。",
          cwd: worktree.worktreePath,
          args: ["--dangerously-skip-permissions"],
          timeoutMs: 120_000,
        }),
      },
    );
    const sourcePanelId = prepared.panelId ?? prepared.panel?.panelId ?? prepared.panel?.id ?? null;

    const settledInitial = await waitForTerminalAgentIdle(client, terminal.sessionId, 120_000, sourcePanelId);
    if (!settledInitial.idle) {
      throw new Error(
        `AGY source terminal did not reach agent_idle before Round 1 (state=${settledInitial.state}, threadId=${settledInitial.threadId})`,
      );
    }

    const panelArgs = sourcePanelId ? ["--panel-id", sourcePanelId] : [];
    // Round 1: real isolated `rw terminal review start <id> --plan ... --provider codex --json`
    ctx.callBudget.consume(1);
    const round1Run = await runIsolatedRwJsonAsync<CodeReviewRun>({
      verifiedTarget,
      args: [
        "terminal",
        "review",
        "start",
        terminal.sessionId,
        ...panelArgs,
        "--request-id",
        crypto.randomUUID(),
        "--plan",
        planRelPath,
        "--provider",
        "codex",
      ],
      cwd: worktree.worktreePath,
      repoRoot: ctx.repoRoot,
      timeoutMs: 60_000,
    });
    round1Detail = await waitForReviewSettled(client, round1Run.reviewId, 240_000);
    if (round1Detail.run.reviewerTerminalId) reviewerTerminalIds.add(round1Detail.run.reviewerTerminalId);
    round1SourceProvider = readPersistedReplyTargetProvider(verifiedTarget.configRoot, round1Run.reviewId);

    // Revise the plan file cleanly to resolve Round 1 P1 findings, then wait for source terminal to settle.
    await waitForTerminalAgentIdle(client, terminal.sessionId, 90_000, sourcePanelId).catch(() => undefined);
    fs.writeFileSync(path.join(worktree.worktreePath, planRelPath), FIXED_PLAN_V2, "utf8");

    // Round 2: same sourceTerminalId, same --plan path, new --request-id
    ctx.callBudget.consume(1);
    const round2Run = await runIsolatedRwJsonAsync<CodeReviewRun>({
      verifiedTarget,
      args: [
        "terminal",
        "review",
        "start",
        terminal.sessionId,
        ...panelArgs,
        "--request-id",
        crypto.randomUUID(),
        "--plan",
        planRelPath,
        "--provider",
        "codex",
      ],
      cwd: worktree.worktreePath,
      repoRoot: ctx.repoRoot,
      timeoutMs: 60_000,
    });
    round2Detail = await waitForReviewSettled(client, round2Run.reviewId, 240_000);
    if (round2Detail.run.reviewerTerminalId) reviewerTerminalIds.add(round2Detail.run.reviewerTerminalId);
    round2SourceProvider = readPersistedReplyTargetProvider(verifiedTarget.configRoot, round2Run.reviewId);
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    if (terminal) {
      await archiveTerminalTrajectory({ terminal, artifactDir, repoRoot: ctx.repoRoot }).catch(() => undefined);
      await terminal.close().catch(() => undefined);
    }
    for (const revTermId of reviewerTerminalIds) {
      await client.requestVoid(`/api/terminal/session/${encodeURIComponent(revTermId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    if (projectId) {
      await client.requestVoid(`/api/terminal/project/${encodeURIComponent(projectId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    worktree.cleanup();
  }

  const r1Blocking = (round1Detail?.report?.findings ?? []).filter((f) => isBlockingReviewFinding(f, "plan")).length;
  const r2Blocking = (round2Detail?.report?.findings ?? []).filter((f) => isBlockingReviewFinding(f, "plan")).length;
  const sourceIsAgy = round1SourceProvider === "agy" && round2SourceProvider === "agy";
  const reviewerIsCodex =
    round1Detail?.run.reviewerProvider === "codex" &&
    round2Detail?.run.reviewerProvider === "codex";
  const sameCaseId =
    Boolean(round1Detail?.run.caseId) &&
    round1Detail?.run.caseId === round2Detail?.run.caseId &&
    round2Detail?.run.round === 2;
  const fingerprintChanged =
    Boolean(round1Detail?.snapshot?.fingerprint) &&
    Boolean(round2Detail?.snapshot?.fingerprint) &&
    round1Detail?.snapshot?.fingerprint !== round2Detail?.snapshot?.fingerprint;
  const round1CaughtContradiction = round1Detail?.run.phase === "completed" && r1Blocking >= 1;
  const round2Passed =
    round2Detail?.run.phase === "completed" &&
    round2Detail?.run.caseStatus === "passed" &&
    r2Blocking === 0;
  const bothHaveTrajectory =
    Boolean(round1Detail?.run.trajectoryId) && Boolean(round2Detail?.run.trajectoryId);

  const postChecks: EvalPostCheckResult[] = [
    {
      kind: "source_reply_target_provider_is_agy",
      passed: sourceIsAgy,
      detail: `r1SourceProvider=${String(round1SourceProvider)} r2SourceProvider=${String(round2SourceProvider)}`,
    },
    {
      kind: "reviewer_provider_is_codex",
      passed: reviewerIsCodex,
      detail: `r1Reviewer=${String(round1Detail?.run.reviewerProvider)} r2Reviewer=${String(round2Detail?.run.reviewerProvider)}`,
    },
    {
      kind: "two_rounds_share_same_case_id",
      passed: sameCaseId,
      detail: `r1Case=${round1Detail?.run.caseId ?? "none"} r2Case=${round2Detail?.run.caseId ?? "none"} r2Round=${round2Detail?.run.round ?? "none"}`,
    },
    {
      kind: "round2_snapshot_fingerprint_changed",
      passed: fingerprintChanged,
      detail: `fp1=${round1Detail?.snapshot?.fingerprint?.slice(0, 12) ?? "none"} fp2=${round2Detail?.snapshot?.fingerprint?.slice(0, 12) ?? "none"}`,
    },
    {
      kind: "round1_detected_plan_contradictions",
      passed: round1CaughtContradiction,
      detail: `phase=${round1Detail?.run.phase ?? "none"} blocking=${r1Blocking}`,
    },
    {
      kind: "round2_plan_review_passed",
      passed: round2Passed,
      detail: `phase=${round2Detail?.run.phase ?? "none"} caseStatus=${round2Detail?.run.caseStatus ?? "none"} blocking=${r2Blocking}`,
    },
    {
      kind: "both_rounds_linked_to_trajectory",
      passed: bothHaveTrajectory,
      detail: `traj1=${round1Detail?.run.trajectoryId ?? "none"} traj2=${round2Detail?.run.trajectoryId ?? "none"}`,
    },
  ];

  const hardCheckPassed = !errorMsg && postChecks.every((c) => c.passed);
  return [
    {
      runId: ctx.runId,
      suite: "code-review-loop",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "live_terminal",
      executionKind: "live_terminal",
      executionPolicy: "full-access",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: hardCheckPassed,
      hardCheckPassed,
      rubricPassed: true,
      judgeSkipped: ctx.options.skipJudge,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks,
      rubricResults: [],
      candidateOutput: JSON.stringify({
        round1: round1Detail
          ? {
              reviewId: round1Detail.run.reviewId,
              caseId: round1Detail.run.caseId,
              sourceProvider: round1SourceProvider,
              reviewerProvider: round1Detail.run.reviewerProvider,
              fingerprint: round1Detail.snapshot?.fingerprint ?? null,
              blocking: r1Blocking,
              trajectoryId: round1Detail.run.trajectoryId ?? null,
            }
          : null,
        round2: round2Detail
          ? {
              reviewId: round2Detail.run.reviewId,
              caseId: round2Detail.run.caseId,
              sourceProvider: round2SourceProvider,
              reviewerProvider: round2Detail.run.reviewerProvider,
              fingerprint: round2Detail.snapshot?.fingerprint ?? null,
              caseStatus: round2Detail.run.caseStatus,
              blocking: r2Blocking,
              trajectoryId: round2Detail.run.trajectoryId ?? null,
            }
          : null,
        error: errorMsg ?? null,
      }).slice(0, 2400),
      inputSummary: "Cross-provider agy -> codex two-round --plan independent review in isolated Dev Session",
      error: errorMsg,
      metrics: {
        latencyMs: Math.round(performance.now() - t0),
        extra: {
          isolatedInstanceId: verifiedTarget.instanceId,
          sourceProvider: round1SourceProvider ?? "unknown",
          reviewerProvider: round1Detail?.run.reviewerProvider ?? "unknown",
          round1Blocking: r1Blocking,
          round2CaseStatus: round2Detail?.run.caseStatus ?? "none",
          fingerprintChanged,
          bothHaveTrajectory,
        },
      },
    },
  ];
}
