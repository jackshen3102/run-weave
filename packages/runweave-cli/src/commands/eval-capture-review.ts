import { existsSync, readdirSync, readFileSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deriveCodeReviewBlockKind,
  type CapturedReviewArtifact,
  type CodeReviewDetail,
  type CodeReviewReport,
  type CodeReviewSnapshot,
} from "@runweave/shared/terminal/code-review";
import type { AuthContext } from "../client/auth-context.js";
import { CliError } from "../errors.js";
import type { CaptureResult } from "./eval-capture.js";

function excerpt(text: string | undefined | null, max = 360): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function shortToken(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9]/g, "");
  return (cleaned.slice(0, 8) || "item").toLowerCase();
}

function safeReadJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function locateLocalReviewDirectory(reviewId: string, env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = [];
  const stateOverride = env.RUNWEAVE_CODE_REVIEW_STATE?.trim();
  if (stateOverride) {
    candidates.push(path.join(path.dirname(path.resolve(stateOverride)), reviewId));
  }
  const homeOverride = env.RUNWEAVE_HOME?.trim();
  const runweaveHome = homeOverride ? path.resolve(homeOverride) : path.join(os.homedir(), ".runweave");

  const scanProfileParent = (parentDir: string, nestedSubdir?: string) => {
    if (!existsSync(parentDir)) return;
    try {
      for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const base = nestedSubdir
          ? path.join(parentDir, entry.name, nestedSubdir)
          : path.join(parentDir, entry.name);
        candidates.push(path.join(base, "terminal-code-reviews", reviewId));
      }
    } catch {
      // ignore unreadable directories
    }
  };

  candidates.push(path.join(runweaveHome, "terminal-code-reviews", reviewId));
  scanProfileParent(path.join(runweaveHome, "browser-profile"));
  scanProfileParent(path.join(runweaveHome, "dev-sessions"), "browser-profile");
  scanProfileParent(path.join(runweaveHome, "dev-sessions"), path.join("data", "backend"));

  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

function collectArtifactManifest(
  reviewDir: string | null,
  report: CodeReviewReport | null,
): CapturedReviewArtifact[] {
  if (!reviewDir || !report) return [];
  const out: CapturedReviewArtifact[] = [];
  // Only Backend-approved artifacts, using its private names and report size limits.
  let remaining = 64 * 1024 * 1024;
  for (const art of report.artifacts) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(art.artifactId)) continue;
    const savedPath = path.join(reviewDir, "saved", "artifacts", art.artifactId);
    try {
      const st = lstatSync(savedPath);
      if (!st.isFile() || st.size > Math.min(remaining, 20 * 1024 * 1024)) continue;
      const bytes = readFileSync(savedPath);
      if (bytes.length !== st.size) continue;
      remaining -= bytes.length;
      out.push({ ...art, sizeBytes: bytes.length, contentBase64: bytes.toString("base64") });
    } catch {
      // Leave missing evidence out of the manifest so contract replay fails explicitly.
    }
  }
  return out;
}

export async function captureFromReview(
  auth: AuthContext,
  rawReviewId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CaptureResult> {
  const reviewId = rawReviewId.trim();
  if (!reviewId) throw new CliError("--from-review requires a review ID", 2);

  const detail = await auth.requestJson<CodeReviewDetail>(
    `/api/terminal/code-reviews/${encodeURIComponent(reviewId)}`,
  );
  const run = detail.run;
  const localDir = locateLocalReviewDirectory(run.reviewId, env);
  const fullSnapshot = localDir
    ? safeReadJson<CodeReviewSnapshot>(path.join(localDir, "input", "snapshot.json"))
    : null;
  const requirements = localDir
    ? safeReadJson<Record<string, unknown>>(path.join(localDir, "input", "requirements.json"))
    : null;
  const rawOutputReport = localDir
    ? safeReadJson<Record<string, unknown>>(path.join(localDir, "output", "report.json"))
    : null;
  const artifactManifest = collectArtifactManifest(localDir, detail.report);

  const capturedAt = new Date().toISOString();
  const token = shortToken(run.reviewId);
  const effectiveBlockKind = run.blockKind ?? deriveCodeReviewBlockKind(run) ?? null;
  const errorCode = run.error?.code ?? null;
  const changedPaths = (fullSnapshot?.entries ?? detail.snapshot?.entries ?? [])
    .map((e) => e.path)
    .slice(0, 6);

  const inputSummary = [
    `Review ${run.reviewId} (kind=${run.kind ?? "code"}, provider=${run.reviewerProvider ?? "codex"}, phase=${run.phase})`,
    effectiveBlockKind ? `BlockKind: ${effectiveBlockKind}` : "",
    errorCode ? `Error: ${errorCode} (${excerpt(run.error?.message, 140)})` : "",
    changedPaths.length ? `Files: ${changedPaths.join(", ")}` : "",
    run.summary ? `Summary: ${excerpt(run.summary, 200)}` : "",
  ]
    .filter(Boolean)
    .join(" | ");

  const candidateOutput = JSON.stringify({
    reviewId: run.reviewId,
    phase: run.phase,
    blockKind: effectiveBlockKind,
    errorCode,
    findingCount: run.findingCount ?? detail.report?.findings.length ?? 0,
    coverageComplete: detail.report?.coverageComplete ?? null,
    stale: run.stale,
    summary: run.summary ?? detail.report?.summary ?? null,
  });

  return {
    kind: "review",
    sourceId: run.reviewId,
    defaultCaseId: `CRL-REV-${token}`,
    defaultExemplarId: `EX-CRL-${token}`,
    defaultGroup: `review-case-${shortToken(run.caseId || run.reviewId)}`,
    defaultTitle: `Captured ${run.kind ?? "code"} review ${token} (${run.phase}${errorCode ? `:${errorCode}` : ""})`,
    defaultRationale: `Captured from live review ${run.reviewId} (phase=${run.phase}, blockKind=${effectiveBlockKind ?? "none"}, error=${errorCode ?? "none"}).`,
    executionKind: "snapshot_replay",
    inputSummary,
    candidateOutput,
    inputPatch: {
      extra: {
        replayKind: "captured_review",
      },
      snapshotData: {
        reviewId: run.reviewId,
        caseId: run.caseId,
        kind: run.kind ?? "code",
        reviewerProvider: run.reviewerProvider ?? "codex",
        originalPhase: run.phase,
        originalBlockKind: effectiveBlockKind,
        originalErrorCode: errorCode,
        findingCount: run.findingCount ?? 0,
        hasFullSnapshot: Boolean(fullSnapshot),
      },
    },
    expectedPatch: {
      expectedOutcome: run.phase,
      expectedDecision: {
        phase: run.phase,
        blockKind: effectiveBlockKind,
        errorCode,
        ...(detail.report
          ? {
              coverageComplete: detail.report.coverageComplete,
              findingCount: detail.report.findings.length,
            }
          : {}),
      },
    },
    snapshot: {
      kind: "review",
      capturedAt,
      baseUrl: auth.baseUrl,
      reviewId: run.reviewId,
      detail,
      fullSnapshot,
      requirements,
      rawOutputReport,
      artifactManifest,
    },
    capturedAt,
  };
}
