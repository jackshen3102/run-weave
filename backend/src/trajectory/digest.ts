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

function extractEditedFiles(spans: readonly TrajectorySpan[]): string[] {
  const seen = new Set<string>();
  const files: string[] = [];
  for (const span of spans) {
    const edited = span.details?.editedFiles;
    if (!edited?.length) continue;
    for (const file of edited) {
      const cleaned = redactTrajectoryText(file, 160);
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      files.push(cleaned);
      if (files.length >= MAX_EDITED_FILES) return files;
    }
  }
  return files;
}

function extractVerificationCommands(
  spans: readonly TrajectorySpan[],
): TrajectoryDigestVerificationCommand[] {
  const raw: TrajectoryDigestVerificationCommand[] = [];
  for (const span of spans) {
    const command = span.details?.command?.trim();
    if (!command) continue;
    const exitCode =
      span.details?.exitCode !== undefined ? span.details.exitCode : null;
    raw.push({
      command: redactTrajectoryText(command, 140),
      exitCode,
      status: span.status,
      at: span.endedAt ?? span.startedAt,
    });
  }
  if (raw.length <= MAX_VERIFICATION_COMMANDS) {
    return raw;
  }
  // Prefer non-zero / failed runs plus the latest succeeded verification run.
  const failed = raw.filter(
    (item) => item.status === "failed" || (item.exitCode !== null && item.exitCode !== 0),
  );
  const succeeded = raw.filter(
    (item) => item.status === "succeeded" || item.exitCode === 0,
  );
  const selected: TrajectoryDigestVerificationCommand[] = [];
  const latestPassed = succeeded.at(-1);
  const failedBudget = latestPassed
    ? MAX_VERIFICATION_COMMANDS - 1
    : MAX_VERIFICATION_COMMANDS;
  selected.push(...failed.slice(-failedBudget));
  if (latestPassed) {
    selected.push(latestPassed);
  }
  if (selected.length < MAX_VERIFICATION_COMMANDS) {
    const used = new Set(selected);
    for (let i = raw.length - 1; i >= 0 && selected.length < MAX_VERIFICATION_COMMANDS; i -= 1) {
      const candidate = raw[i]!;
      if (!used.has(candidate)) {
        selected.push(candidate);
        used.add(candidate);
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
  const ids = new Set<string>();
  for (const span of spans) {
    if (span.kind !== "experience_inject") continue;
    for (const id of span.details?.experienceIds ?? []) {
      const cleaned = redactTrajectoryText(id, 80);
      if (cleaned) ids.add(cleaned);
      if (ids.size >= MAX_EXPERIENCES) return [...ids];
    }
  }
  return [...ids];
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
    // Trim lowest-priority sections first:
    // 7: injectedExperiences -> supervisionSummary -> 6: recentFailures -> 5: verificationCommands -> 4: editedFiles -> 3: reviews -> 2: subtasks
    while (!fits() && digest.injectedExperiences.length > 0) {
      digest.injectedExperiences.pop();
    }
    if (!fits() && digest.supervisionSummary) {
      digest.supervisionSummary = truncateUtf8(digest.supervisionSummary, 100);
      if (!fits()) delete digest.supervisionSummary;
    }
    while (!fits() && digest.recentFailures.length > 0) {
      digest.recentFailures.shift();
    }
    while (!fits() && digest.verificationCommands.length > 1) {
      // Keep the last non-zero or latest verification command as long as possible.
      const removableIdx = digest.verificationCommands.findIndex(
        (cmd) => cmd.status !== "failed" && (cmd.exitCode === null || cmd.exitCode === 0),
      );
      digest.verificationCommands.splice(removableIdx >= 0 ? removableIdx : 0, 1);
    }
    while (!fits() && digest.editedFiles.length > 0) {
      digest.editedFiles.pop();
    }
    if (!fits() && digest.verificationCommands.length > 0) {
      digest.verificationCommands.pop();
    }
    // Trim verbose summaries on reviews & subtasks before dropping entries.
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
    while (!fits() && digest.reviews.length > 0) {
      digest.reviews.pop();
    }
    while (!fits() && digest.subtasks.length > 0) {
      digest.subtasks.pop();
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
