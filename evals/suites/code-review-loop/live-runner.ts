import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { isBlockingReviewFinding } from "../../../backend/src/terminal/code-review/delivery";
import { buildCodeReviewPrompt } from "../../../backend/src/terminal/code-review/prompt";
import { saveReviewReport } from "../../../backend/src/terminal/code-review/report";
import { captureReviewSnapshot, reviewDigest } from "../../../backend/src/terminal/code-review/snapshot";
import { CodeReviewStore, type ReviewRequirements } from "../../../backend/src/terminal/code-review/store";
import * as judgeNs from "../../core/judge.ts";
import type { ModelCliProvider } from "../../core/judge.ts";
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
