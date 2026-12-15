import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  deriveCodeReviewBlockKind,
  type CapturedReviewArtifact,
  type CodeReviewBlockKind,
  type CodeReviewDetail,
  type CodeReviewKind,
  type CodeReviewPhase,
  type CodeReviewReport,
  type CodeReviewSnapshot,
} from "@runweave/shared/terminal/code-review";
import { isBlockingReviewFinding } from "../../../backend/src/terminal/code-review/delivery";
import { buildCodeReviewPrompt } from "../../../backend/src/terminal/code-review/prompt";
import { codeReviewReportSchema, saveReviewReport } from "../../../backend/src/terminal/code-review/report";
import type { ReviewRequirements } from "../../../backend/src/terminal/code-review/requirements";
import { reviewDigest } from "../../../backend/src/terminal/code-review/snapshot";
import {
  CodeReviewError,
  CodeReviewStore,
  REVIEW_REPORT_FILENAME,
} from "../../../backend/src/terminal/code-review/store";
import { invokeModelCli, type ModelCliProvider } from "../../core/judge.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";

interface CapturedReviewSnapshotFile {
  kind: "review";
  reviewId: string;
  detail: CodeReviewDetail;
  fullSnapshot?: CodeReviewSnapshot | null;
  requirements?: ReviewRequirements | null;
  rawOutputReport?: Record<string, unknown> | null;
  artifactManifest?: CapturedReviewArtifact[];
}

export function isCapturedReviewReplayCase(evalCase: EvalCase): boolean {
  if (evalCase.executionKind !== "snapshot_replay") return false;
  if (evalCase.input.extra?.replayKind === "captured_review") return true;
  if (evalCase.sourceRef?.kind === "review") return true;
  const hasBatch = typeof evalCase.input.extra?.replayBatch === "string" && evalCase.input.extra.replayBatch.length > 0;
  return !hasBatch && Boolean(evalCase.input.snapshotRef || evalCase.input.snapshotPath || evalCase.sourceRef?.snapshotPath);
}

function restoreArtifacts(
  outputDir: string,
  manifest: CapturedReviewArtifact[],
  report: CodeReviewReport,
): string[] {
  const missing: string[] = [];
  for (const art of report.artifacts) {
    const file = manifest.find((m) => m.artifactId === art.artifactId && m.path === art.path && m.mimeType === art.mimeType);
    const bytes = file?.contentBase64 !== undefined
      ? Buffer.from(file.contentBase64, "base64")
      : file?.textPreview !== undefined ? Buffer.from(file.textPreview) : null;
    if (!bytes?.length || bytes.length !== file?.sizeBytes || path.isAbsolute(art.path) ||
        art.path.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) {
      missing.push(art.artifactId);
      continue;
    }
    const full = path.join(outputDir, art.path);
    fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
    fs.writeFileSync(full, bytes, { mode: 0o600 });
  }
  return missing;
}

export async function runCapturedCodeReviewReplay(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const snapFilePath = String(
    evalCase.input.snapshotRef ?? evalCase.input.snapshotPath ?? evalCase.sourceRef?.snapshotPath ?? "",
  ).trim();
  if (!snapFilePath || !fs.existsSync(snapFilePath)) {
    throw new Error(`Captured review snapshot file not found for ${evalCase.id}: "${snapFilePath}"`);
  }
  const captured = JSON.parse(fs.readFileSync(snapFilePath, "utf8")) as CapturedReviewSnapshotFile;
  const detail = captured.detail;
  const run = detail.run;
  const reviewId = run.reviewId;
  if (!/^[a-zA-Z0-9_-]+$/.test(reviewId) || captured.reviewId !== reviewId || captured.kind !== "review") {
    throw new Error("Invalid captured review identity");
  }
  const kind: CodeReviewKind = run.kind ?? "code";
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `rw-crl-cap-${evalCase.id}-`)));

  const rerunReviewer =
    ctx.options.ablationFlags?.rerunReviewer === true ||
    ctx.options.ablationFlags?.rerunReviewer === "1" ||
    evalCase.input.extra?.replayMode === "rerun_reviewer";

  try {
    const store = new CodeReviewStore(path.join(tmpDir, "reviews"));
    await store.initialize();
    await store.prepare(reviewId);

    const rawReportObj = captured.rawOutputReport ?? detail.report;
    const snapshot = captured.fullSnapshot;
    const requirements = captured.requirements ?? null;
    const validSnapshot = snapshot != null && snapshot.fingerprint === reviewDigest({
      head: snapshot.head, rootPath: snapshot.rootPath, entries: snapshot.entries,
    }) && (!detail.snapshot || (snapshot.snapshotId === detail.snapshot.snapshotId &&
      snapshot.fingerprint === detail.snapshot.fingerprint));
    const postChecks: EvalPostCheckResult[] = [{
      kind: "captured_review_snapshot",
      passed: validSnapshot,
      detail: validSnapshot ? "Verified frozen snapshot" : "Missing or mismatched frozen input/snapshot.json",
    }];
    let submissionText: string | null = null;
    if (validSnapshot) {
      const inputFile = path.join(store.input(reviewId), "snapshot.json");
      fs.writeFileSync(inputFile, JSON.stringify(snapshot), { mode: 0o600 });
      if (requirements) {
        fs.writeFileSync(path.join(store.input(reviewId), "requirements.json"), JSON.stringify(requirements), { mode: 0o600 });
      }

      const prompt = buildCodeReviewPrompt({
        reviewId,
        round: run.round ?? 1,
        previousReportedRounds: Math.max(0, (run.caseReportedRounds ?? 1) - 1),
        snapshot,
        inputPath: inputFile,
        outputPath: store.output(reviewId),
        requirements,
      });

      postChecks.push({
        kind: "captured_review_prompt_built",
        passed: prompt.includes(reviewId) && prompt.includes(snapshot.fingerprint),
        detail: `Built ${kind} review prompt (${Buffer.byteLength(prompt)} bytes)`,
      });

      if (rerunReviewer) {
        ctx.callBudget.consume(1);
        const provider = ((ctx.options.provider ?? run.reviewerProvider ?? "codex").toLowerCase()) as ModelCliProvider;
        const cwd = fs.existsSync(snapshot.rootPath) ? snapshot.rootPath : ctx.repoRoot;
        await invokeModelCli({
          provider,
          model: ctx.options.model,
          effort: ctx.options.effort,
          prompt,
          timeoutMs: 15 * 60 * 1000,
          cwd,
          fullAccess: true,
          extraDirs: [tmpDir],
        });
        const outReportPath = path.join(store.output(reviewId), REVIEW_REPORT_FILENAME);
        if (fs.existsSync(outReportPath)) {
          submissionText = fs.readFileSync(outReportPath, "utf8");
        }
      } else if (rawReportObj) {
        const parsed = codeReviewReportSchema.safeParse(rawReportObj);
        const missing = parsed.success ? restoreArtifacts(store.output(reviewId), captured.artifactManifest ?? [], parsed.data) : [];
        if (missing.length) {
          postChecks.push({ kind: "captured_review_evidence", passed: false, detail: `Missing or incomplete artifacts: ${missing.join(", ")}` });
        } else {
          submissionText = JSON.stringify(rawReportObj);
        }
      }
    }

    let actualPhase: CodeReviewPhase | null = null;
    let actualErrorCode: string | null = null;
    let actualBlockKind: CodeReviewBlockKind | null = null;
    let savedReport: CodeReviewReport | null = null;

    if (submissionText !== null && snapshot) {
      try {
        savedReport = await saveReviewReport(store, reviewId, snapshot, submissionText, requirements);
        const hasBlocking = savedReport.findings.some((f) => isBlockingReviewFinding(f, kind));
        const unverified = !hasBlocking && !savedReport.coverageComplete;
        const staleCannotPass = kind === "plan" && Boolean(run.stale) && !hasBlocking && !unverified;
        actualPhase = unverified ? "blocked" : "completed";
        const goalFailed = savedReport.checks.some(
          (c) => c.description.startsWith("目标核验：") && c.status === "failed",
        );
        actualErrorCode = unverified
          ? goalFailed
            ? "review_goal_failed"
            : "review_incomplete"
          : staleCannotPass
            ? "review_stale"
            : null;
        actualBlockKind =
          deriveCodeReviewBlockKind({
            phase: actualPhase,
            error: actualErrorCode ? { code: actualErrorCode, message: actualErrorCode } : null,
          }) ?? null;
      } catch (err) {
        if (err instanceof CodeReviewError) {
          actualPhase = "blocked";
          actualErrorCode = err.code;
          actualBlockKind = deriveCodeReviewBlockKind({ phase: "blocked", error: { code: err.code, message: err.message } }) ?? "runtime_fault";
        } else {
          throw err;
        }
      }
    } else if (postChecks.every((check) => check.passed)) {
      postChecks.push({ kind: "captured_review_submission", passed: false, detail: "No Reviewer report to validate" });
    }

    const expDec = (evalCase.expected.expectedDecision ?? {}) as Record<string, unknown>;
    const expPhase = (expDec.phase as string | undefined) ?? evalCase.expected.expectedOutcome;
    if (expPhase) {
      postChecks.push({
        kind: "captured_review_phase",
        passed: actualPhase === expPhase,
        detail: `expected phase=${expPhase}, got ${actualPhase}`,
      });
    }
    if (expDec.blockKind !== undefined) {
      postChecks.push({
        kind: "captured_review_block_kind",
        passed: (actualBlockKind ?? null) === (expDec.blockKind ?? null),
        detail: `expected blockKind=${String(expDec.blockKind ?? null)}, got ${String(actualBlockKind)}`,
      });
    }
    if (expDec.errorCode !== undefined) {
      postChecks.push({
        kind: "captured_review_error_code",
        passed: (actualErrorCode ?? null) === (expDec.errorCode ?? null),
        detail: `expected errorCode=${String(expDec.errorCode ?? null)}, got ${String(actualErrorCode)}`,
      });
    }
    if (typeof expDec.coverageComplete === "boolean") {
      postChecks.push({
        kind: "captured_review_coverage",
        passed: savedReport?.coverageComplete === expDec.coverageComplete,
        detail: `expected coverageComplete=${String(expDec.coverageComplete)}, got ${String(savedReport?.coverageComplete ?? "unavailable")}`,
      });
    }

    const expectedCount = expDec.findingCount ?? detail.report?.findings.length;
    if (typeof expectedCount === "number") {
      postChecks.push({
        kind: "captured_review_findings",
        passed: savedReport?.findings.length === expectedCount,
        detail: `expected findingCount=${expectedCount}, got ${savedReport?.findings.length ?? "unavailable"}`,
      });
    }
    if (detail.report && savedReport) {
      const countBlocking = (report: CodeReviewReport) => report.findings.filter((f) => isBlockingReviewFinding(f, kind)).length;
      const expected = countBlocking(detail.report);
      const actual = countBlocking(savedReport);
      postChecks.push({
        kind: "captured_review_blocking_findings",
        passed: actual === expected,
        detail: `expected blocking findings=${expected}, got ${actual}`,
      });
    }
    const passed = postChecks.every((c) => c.passed);
    const candidateOutput = JSON.stringify({
      reviewId,
      replayMode: rerunReviewer ? "rerun_reviewer" : "contract",
      phase: actualPhase,
      blockKind: actualBlockKind,
      errorCode: actualErrorCode,
      findingCount: savedReport?.findings.length ?? null,
      coverageComplete: savedReport?.coverageComplete ?? null,
      summary: savedReport?.summary ?? null,
    });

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
        executionKind: "snapshot_replay",
        executionPolicy: rerunReviewer ? "full-access" : "none",
        startedAt,
        finishedAt: new Date().toISOString(),
        passed,
        hardCheckPassed: passed,
        rubricPassed: true,
        judgeSkipped: true,
        vetoTriggered: false,
        vetoViolations: [],
        postChecks,
        rubricResults: [],
        candidateOutput,
        inputSummary: evalCase.title ?? `Captured review ${reviewId}`,
        metrics: {
          latencyMs: Math.round(performance.now() - t0),
          extra: {
            replayKind: "captured_review",
            replayMode: rerunReviewer ? "rerun_reviewer" : "contract",
            phase: actualPhase ?? "unavailable",
            blockKind: actualBlockKind ?? "none",
            errorCode: actualErrorCode ?? "none",
          },
        },
      },
    ];
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
