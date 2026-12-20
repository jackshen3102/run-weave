import {
  TRAJECTORY_DIGEST_DEFAULT_MAX_BYTES,
  type TrajectoryDigest,
  type TrajectoryDigestFailure,
  type TrajectoryDigestReview,
  type TrajectoryDigestSubtask,
  type TrajectoryDigestVerificationCommand,
  type TrajectorySpan,
  type TrajectoryTree,
} from "@runweave/shared/trajectory";
import { redactTrajectoryText, truncateUtf8 } from "./redaction";

const MAX_EDITED_FILES = 20;
const MAX_VERIFICATION_COMMANDS = 8;
const MAX_RECENT_FAILURES = 6;
const MAX_SUBTASKS = 8;
const MAX_REVIEWS = 6;
const MAX_EXPERIENCES = 12;

export interface BuildTrajectoryDigestOptions {
  maxBytes?: number;
}

function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function measureBytes(digest: TrajectoryDigest): number {
  return Buffer.byteLength(JSON.stringify(digest), "utf8");
}

function finalizeByteLength(digest: TrajectoryDigest, maxBytes: number): TrajectoryDigest {
  // Re-compute byteLength iteratively so the serialized JSON including byteLength obeys maxBytes.
  digest.byteLength = measureBytes(digest);
  const adjusted = measureBytes(digest);
  if (adjusted !== digest.byteLength) {
    digest.byteLength = adjusted;
  }
  if (digest.byteLength > maxBytes) {
    digest.truncated = true;
    digest.byteLength = measureBytes(digest);
  }
  return digest;
}

const SCRATCH_OR_TEMP_PATH_PATTERN =
  /(?:^|\/)(?:\.gemini\/antigravity-cli\/brain\/[^/]+\/scratch|scratch|tmp|private\/tmp|var\/folders)\/|\.(?:tmp|draft)$/i;

const REPO_ANCHOR_SEGMENTS = [
  "/packages/",
  "/backend/",
  "/frontend/",
  "/electron/",
  "/app-server/",
  "/evals/",
  "/scripts/",
  "/plugins/",
  "/docs/",
] as const;

function normalizeDigestFilePath(rawPath: string): string | null {
  const redacted = redactTrajectoryText(rawPath, 240).replace(/\\/g, "/").trim();
  if (!redacted) return null;
  if (SCRATCH_OR_TEMP_PATH_PATTERN.test(redacted)) return null;

  let simplified = redacted;
  const worktreeMatch = /\/\.worktree\/[^/]+\/(.+)$/.exec(simplified);
  if (worktreeMatch?.[1]) {
    simplified = worktreeMatch[1];
  } else if (simplified.startsWith("/")) {
    let anchored = false;
    for (const anchor of REPO_ANCHOR_SEGMENTS) {
      const idx = simplified.lastIndexOf(anchor);
      if (idx >= 0) {
        simplified = simplified.slice(idx + 1);
        anchored = true;
        break;
      }
    }
    if (!anchored && simplified.length > 72) {
      const parts = simplified.split("/").filter(Boolean);
      if (parts.length > 4) {
        simplified = `.../${parts.slice(-4).join("/")}`;
      }
    }
  }
  return redactTrajectoryText(simplified, 140) || null;
}

function extractEditedFiles(spans: readonly TrajectorySpan[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const span of spans) {
    const edited = span.details?.editedFiles;
    if (!edited?.length) continue;
    for (const file of edited) {
      const cleaned = normalizeDigestFilePath(file);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      files.push(cleaned);
      if (files.length >= MAX_EDITED_FILES) return files;
    }
  }
  return files;
}

const INTERNAL_REVIEW_PLUMBING_PATTERN = /[/\\]terminal-code-reviews[/\\]/i;
const LIKELY_VERIFICATION_COMMAND_PATTERN =
  /\b(?:pnpm|npm|yarn|bun|npx|rw|pytest|cargo|swift|xcodebuild|vitest|jest|playwright|tsc|eslint)\b[^\n]*\b(?:typecheck|lint|test[a-z0-9:_-]*|verify[a-z0-9:_-]*|check[a-z0-9:_-]*|build[a-z0-9:_-]*|audit[a-z0-9:_-]*|validate[a-z0-9:_-]*|eval|gate|doctor)\b|\b(?:tsc|eslint|vitest|jest|pytest)\b/i;

function isFailedVerificationEntry(item: TrajectoryDigestVerificationCommand): boolean {
  return item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0);
}

function selectVerificationBudget(
  candidates: readonly TrajectoryDigestVerificationCommand[],
  limit: number,
): TrajectoryDigestVerificationCommand[] {
  if (candidates.length <= limit) return [...candidates];
  const failed = candidates.filter(isFailedVerificationEntry);
  const succeeded = candidates.filter(
    (item) => item.status === "succeeded" || item.exitCode === 0,
  );
  const selected: TrajectoryDigestVerificationCommand[] = [];
  const latestPassed = succeeded.at(-1);
  const failedBudget = latestPassed ? Math.max(0, limit - 1) : limit;
  selected.push(...failed.slice(-failedBudget));
  if (latestPassed) selected.push(latestPassed);
  if (selected.length < limit) {
    const used = new Set(selected);
    for (let i = candidates.length - 1; i >= 0 && selected.length < limit; i -= 1) {
      const candidate = candidates[i]!;
      if (!used.has(candidate)) {
        selected.push(candidate);
        used.add(candidate);
      }
    }
  }
  return selected;
}

function extractVerificationCommands(
  spans: readonly TrajectorySpan[],
): TrajectoryDigestVerificationCommand[] {
  const rootTermId = spans.find((s) => s.kind === "root_terminal")?.terminalSessionId;
  const reviewSpanIds = new Set(
    spans.filter((s) => s.kind === "code_review").map((s) => s.spanId),
  );
  const reviewTermIds = new Set(
    spans
      .filter((s) => s.kind === "code_review" && s.terminalSessionId)
      .map((s) => s.terminalSessionId!),
  );

  type Candidate = {
    item: TrajectoryDigestVerificationCommand;
    isReviewPlumbing: boolean;
    isVerification: boolean;
  };
  const dedupedByKey = new Map<string, Candidate>();
  for (const span of spans) {
    const rawCommand = span.details?.command?.trim();
    if (!rawCommand) continue;
    const exitCode =
      span.details?.exitCode !== undefined ? span.details.exitCode : null;
    const command = redactTrajectoryText(rawCommand, 140);
    const item: TrajectoryDigestVerificationCommand = {
      command,
      exitCode,
      status: span.status,
      at: span.endedAt ?? span.startedAt,
    };
    const isReviewSpan = Boolean(
      (span.parentSpanId && reviewSpanIds.has(span.parentSpanId)) ||
        (span.terminalSessionId &&
          span.terminalSessionId !== rootTermId &&
          reviewTermIds.has(span.terminalSessionId)),
    );
    const isReviewPlumbing =
      INTERNAL_REVIEW_PLUMBING_PATTERN.test(rawCommand) || isReviewSpan;
    const isVerification =
      !INTERNAL_REVIEW_PLUMBING_PATTERN.test(rawCommand) &&
      LIKELY_VERIFICATION_COMMAND_PATTERN.test(rawCommand);
    const bucket = isFailedVerificationEntry(item) ? "fail" : "other";
    const key = `${command}\0${bucket}`;
    // Keep latest occurrence per (command, outcomeBucket) so polling loops collapse to 1 entry.
    dedupedByKey.delete(key);
    dedupedByKey.set(key, { item, isReviewPlumbing, isVerification });
  }

  const deduped = [...dedupedByKey.values()];
  if (deduped.length === 0) return [];
  const nonPlumbing = deduped.filter((c) => !c.isReviewPlumbing);
  const pool = nonPlumbing.length > 0 ? nonPlumbing : deduped;
  if (pool.length <= MAX_VERIFICATION_COMMANDS) {
    return pool.map((c) => c.item).sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  }

  const primary = pool.filter((c) => c.isVerification).map((c) => c.item);
  const selected = selectVerificationBudget(primary, MAX_VERIFICATION_COMMANDS);
  if (selected.length < MAX_VERIFICATION_COMMANDS) {
    const used = new Set(selected);
    const fallback = selectVerificationBudget(
      pool.filter((c) => !c.isVerification).map((c) => c.item),
      MAX_VERIFICATION_COMMANDS - selected.length,
    );
    for (const item of fallback) {
      if (!used.has(item)) {
        selected.push(item);
        used.add(item);
      }
    }
  }
  return selected.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
}

function extractRecentFailures(
  spans: readonly TrajectorySpan[],
): TrajectoryDigestFailure[] {
  const failures: TrajectoryDigestFailure[] = [];
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    if (span.status !== "failed" && span.status !== "blocked") continue;
    if (span.kind === "code_review" || span.kind === "subtask") continue;
    failures.push({
      label: redactTrajectoryText(span.label, 120),
      ...(span.code ? { code: redactTrajectoryText(span.code, 80) } : {}),
      ...(span.terminalSessionId ? { terminalSessionId: span.terminalSessionId } : {}),
      at: span.endedAt ?? span.startedAt,
    });
    if (failures.length >= MAX_RECENT_FAILURES) break;
  }
  return failures.reverse();
}

function extractSubtasks(spans: readonly TrajectorySpan[]): TrajectoryDigestSubtask[] {
  const subtasks: TrajectoryDigestSubtask[] = [];
  for (const span of spans) {
    if (span.kind !== "subtask") continue;
    const taskId =
      span.details?.taskId ??
      (span.pointer.locator.startsWith("task://")
        ? span.pointer.locator.slice("task://".length)
        : span.spanId);
    subtasks.push({
      taskId: redactTrajectoryText(taskId, 80),
      ...(span.terminalSessionId !== undefined
        ? { terminalSessionId: span.terminalSessionId }
        : {}),
      goal: redactTrajectoryText(span.label, 140),
      status: span.status,
      ...(span.details?.summary
        ? { summary: redactTrajectoryText(span.details.summary, 180) }
        : {}),
    });
  }
  return subtasks.slice(-MAX_SUBTASKS);
}

function extractReviews(spans: readonly TrajectorySpan[]): TrajectoryDigestReview[] {
  const reviews: TrajectoryDigestReview[] = [];
  for (const span of spans) {
    if (span.kind !== "code_review") continue;
    const reviewId =
      span.details?.reviewId ??
      (span.pointer.locator.startsWith("review://")
        ? span.pointer.locator.slice("review://".length)
        : span.spanId);
    reviews.push({
      reviewId: redactTrajectoryText(reviewId, 80),
      kind: span.details?.reviewKind ?? "code",
      round: span.metrics?.round ?? 1,
      status: span.status,
      ...(span.details?.findingCount !== undefined
        ? { findingCount: span.details.findingCount }
        : {}),
      ...(span.details?.summary
        ? { summary: redactTrajectoryText(span.details.summary, 180) }
        : {}),
      ...(span.details?.blocker
        ? { blocker: redactTrajectoryText(span.details.blocker, 160) }
        : {}),
    });
  }
  return reviews.slice(-MAX_REVIEWS);
}

function extractSupervisionSummary(
  spans: readonly TrajectorySpan[],
): string | undefined {
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    if (span.kind !== "supervision") continue;
    const text = span.details?.summary || span.label;
    const redacted = redactTrajectoryText(text, 220);
    if (redacted) return redacted;
  }
  return undefined;
}

function extractInjectedExperiences(spans: readonly TrajectorySpan[]): string[] {
  // Scan newest -> oldest so large trees retain the latest MAX_EXPERIENCES entries,
  // then reverse back to chronological order (latest at the tail).
  const latestFirst: string[] = [];
  const seen = new Set<string>();
  for (let i = spans.length - 1; i >= 0; i -= 1) {
    const span = spans[i]!;
    if (span.kind !== "experience_inject") continue;
    const expIds = span.details?.experienceIds ?? [];
    for (let j = expIds.length - 1; j >= 0; j -= 1) {
      const cleaned = redactTrajectoryText(expIds[j]!, 80);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      latestFirst.push(cleaned);
      if (latestFirst.length >= MAX_EXPERIENCES) {
        return latestFirst.reverse();
      }
    }
  }
  return latestFirst.reverse();
}

export function buildTrajectoryDigest(
  tree: TrajectoryTree,
  options?: BuildTrajectoryDigestOptions,
): TrajectoryDigest {
  const maxBytes = Math.max(
    256,
    Math.floor(options?.maxBytes ?? TRAJECTORY_DIGEST_DEFAULT_MAX_BYTES),
  );
  const terminalIds = new Set<string>([tree.rootTerminalSessionId]);
  for (const span of tree.spans) {
    if (span.terminalSessionId) {
      terminalIds.add(span.terminalSessionId);
    }
  }
  const startMs = parseIsoMs(tree.createdAt);
  const endMs = parseIsoMs(tree.updatedAt);
  const durationSec =
    startMs !== null && endMs !== null && endMs >= startMs
      ? Math.round((endMs - startMs) / 1000)
      : 0;

  const subtasks = extractSubtasks(tree.spans);
  const reviews = extractReviews(tree.spans);
  const editedFiles = extractEditedFiles(tree.spans);
  const verificationCommands = extractVerificationCommands(tree.spans);
  const recentFailures = extractRecentFailures(tree.spans);
  const supervisionSummary = extractSupervisionSummary(tree.spans);
  const injectedExperiences = extractInjectedExperiences(tree.spans);

  const digest: TrajectoryDigest = {
    trajectoryId: redactTrajectoryText(tree.trajectoryId, 128),
    rootTerminalSessionId: redactTrajectoryText(tree.rootTerminalSessionId, 128),
    terminalCount: terminalIds.size,
    durationSec,
    editedFiles,
    verificationCommands,
    recentFailures,
    subtasks,
    reviews,
    ...(supervisionSummary ? { supervisionSummary } : {}),
    injectedExperiences,
    truncated: false,
    byteLength: 0,
  };

  // Reserve a few bytes for byteLength growth (e.g. 0 -> 4096 adds 3 digits).
  const fits = () => measureBytes({ ...digest, byteLength: maxBytes }) <= maxBytes;

  if (!fits()) {
    digest.truncated = true;
    // When maxBytes >= 1024, reserve space for at least 1 latest experience ID
    // and up to 2 recent failures so verbose historical review text cannot wipe
    // out active failure diagnostics during handoff/supervision.
    const minReservedExperiences =
      maxBytes >= 1024 && digest.injectedExperiences.length > 0 ? 1 : 0;
    const minReservedFailures =
      maxBytes >= 1024 ? Math.min(2, digest.recentFailures.length) : 0;

    while (!fits() && digest.injectedExperiences.length > minReservedExperiences) {
      digest.injectedExperiences.shift();
    }
    if (!fits() && digest.supervisionSummary) {
      digest.supervisionSummary = truncateUtf8(digest.supervisionSummary, 100);
      if (!fits()) delete digest.supervisionSummary;
    }
    while (!fits() && digest.recentFailures.length > minReservedFailures) {
      digest.recentFailures.shift();
    }
    while (!fits() && digest.verificationCommands.length > 1) {
      // Keep the last non-zero or latest verification command as long as possible.
      const removableIdx = digest.verificationCommands.findIndex(
        (cmd) => cmd.status !== "failed" && (cmd.exitCode === null || cmd.exitCode === 0),
      );
      digest.verificationCommands.splice(removableIdx >= 0 ? removableIdx : 0, 1);
    }
    // Compress verbose review/subtask summaries and trim oldest historical rounds
    // before dropping reserved recentFailures or editedFiles.
    if (!fits()) {
      for (const review of digest.reviews) {
        if (review.summary) review.summary = truncateUtf8(review.summary, 96);
        if (review.blocker) review.blocker = truncateUtf8(review.blocker, 96);
      }
      for (const subtask of digest.subtasks) {
        subtask.goal = truncateUtf8(subtask.goal, 96);
        if (subtask.summary) subtask.summary = truncateUtf8(subtask.summary, 96);
      }
    }
    while (!fits() && digest.reviews.length > 2) {
      digest.reviews.shift();
    }
    while (!fits() && digest.subtasks.length > 2) {
      digest.subtasks.shift();
    }
    while (!fits() && digest.editedFiles.length > 0) {
      digest.editedFiles.pop();
    }
    if (!fits()) {
      for (const review of digest.reviews) {
        if (review.summary) review.summary = truncateUtf8(review.summary, 64);
        if (review.blocker) review.blocker = truncateUtf8(review.blocker, 64);
      }
      for (const subtask of digest.subtasks) {
        subtask.goal = truncateUtf8(subtask.goal, 64);
        if (subtask.summary) subtask.summary = truncateUtf8(subtask.summary, 64);
      }
    }
    while (!fits() && digest.reviews.length > 1) {
      digest.reviews.shift();
    }
    while (!fits() && digest.subtasks.length > 1) {
      digest.subtasks.shift();
    }
    while (!fits() && digest.recentFailures.length > 0) {
      digest.recentFailures.shift();
    }
    if (!fits() && digest.verificationCommands.length > 0) {
      digest.verificationCommands.pop();
    }
    while (!fits() && digest.reviews.length > 0) {
      digest.reviews.pop();
    }
    while (!fits() && digest.subtasks.length > 0) {
      digest.subtasks.pop();
    }
    // Last-resort fallback: only if the reserved experience itself overflows tiny budgets.
    while (!fits() && digest.injectedExperiences.length > 0) {
      digest.injectedExperiences.shift();
    }
  }

  return finalizeByteLength(digest, maxBytes);
}

export function formatTrajectoryDigestMarkdown(
  digest: TrajectoryDigest,
  options?: { maxBytes?: number },
): string {
  const maxBytes = Math.max(256, Math.floor(options?.maxBytes ?? 2048));
  const lines: string[] = [
    `- Trajectory ID: \`${digest.trajectoryId}\` (inspect via \`rw trajectory show ${digest.trajectoryId}\`)`,
    `- Scope: ${digest.terminalCount} terminal(s), duration ~${digest.durationSec}s`,
  ];
  if (digest.subtasks.length > 0) {
    lines.push("- Subtasks:");
    for (const sub of digest.subtasks) {
      const summary = sub.summary ? ` — ${sub.summary}` : "";
      lines.push(`  - [${sub.status}] ${sub.taskId}: ${sub.goal}${summary}`);
    }
  }
  if (digest.reviews.length > 0) {
    lines.push("- Reviews:");
    for (const rev of digest.reviews) {
      const findings =
        rev.findingCount !== undefined && rev.findingCount !== null
          ? `, findings=${rev.findingCount}`
          : "";
      const note = rev.blocker
        ? ` — blocker: ${rev.blocker}`
        : rev.summary
          ? ` — ${rev.summary}`
          : "";
      lines.push(`  - [${rev.status}] ${rev.kind} round ${rev.round}${findings}${note}`);
    }
  }
  if (digest.editedFiles.length > 0) {
    lines.push(`- Edited Files: ${digest.editedFiles.join(", ")}`);
  }
  if (digest.verificationCommands.length > 0) {
    lines.push("- Verification Commands:");
    for (const cmd of digest.verificationCommands) {
      const exitLabel = cmd.exitCode !== null ? `exit=${cmd.exitCode}` : cmd.status;
      lines.push(`  - \`${cmd.command}\` (${exitLabel})`);
    }
  }
  if (digest.recentFailures.length > 0) {
    lines.push("- Recent Failures / Dead Ends:");
    for (const fail of digest.recentFailures) {
      const code = fail.code ? ` (${fail.code})` : "";
      lines.push(`  - ${fail.label}${code}`);
    }
  }
  if (digest.supervisionSummary) {
    lines.push(`- Supervision: ${digest.supervisionSummary}`);
  }
  if (digest.injectedExperiences.length > 0) {
    lines.push(`- Injected Experiences: ${digest.injectedExperiences.join(", ")}`);
  }
  const assembled = lines.join("\n");
  if (Buffer.byteLength(assembled, "utf8") <= maxBytes) {
    return assembled;
  }
  return truncateUtf8(assembled, maxBytes);
}
