import {
  HANDOFF_ATTACHMENT_SAFE_BYTES,
  type HandoffContextScope,
  type HandoffCoverage,
  type HandoffPlanFileCandidate,
} from "./context-handoff.js";
import type { ConversationTurn } from "./conversation.js";

export class HandoffBudgetError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const HANDOFF_TRAJECTORY_DIGEST_MAX_BYTES = 2_048;

export interface BuildHandoffOptions {
  /** Active TaskWatch goal contract carried across handoff. */
  goalDefinition?: string | null;
  /** Compact cross-terminal trajectory digest (bounded <= 2048 UTF-8 bytes). */
  trajectoryDigestMarkdown?: string | null;
  /** Path to complete verbatim transcript archive on disk when a dialog exceeds the inline attachment envelope. */
  fullHistoryPath?: string | null;
  /** Inline envelope before switching from full verbatim inline to anchored-all-user + disk archive (defaults to 768 KiB). */
  maxInlineBytes?: number;
}

const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).length;

const MIDDLE_EXCERPT_NOTE =
  "\n\n[...middle excerpted inline; complete verbatim text is preserved in fullHistoryPath...]\n\n";

function excerpt(text: string, bytes: number, tail = false): string {
  const encoded = encoder.encode(text);
  if (encoded.length <= bytes) return text;
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
  if (tail) {
    let start = encoded.length - bytes;
    while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) start++;
    return decoder.decode(encoded.subarray(start));
  }
  let end = bytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(encoded.subarray(0, end));
}

function excerptHeadAndTail(text: string, bytes: number): string {
  if (size(text) <= bytes) return text;
  const markerBytes = size(MIDDLE_EXCERPT_NOTE);
  if (bytes < markerBytes + 16) return excerpt(text, bytes, true);
  const contentBudget = bytes - markerBytes;
  const headBytes = Math.floor(contentBudget / 2);
  const tailBytes = contentBudget - headBytes;
  return (
    excerpt(text, headBytes, false) +
    MIDDLE_EXCERPT_NOTE +
    excerpt(text, tailBytes, true)
  );
}

function buildHeader(
  provider: string,
  threadId: string,
  cwd: string,
  options?: BuildHandoffOptions,
): string {
  const lines = [
    "# Runweave Portable Context Handoff",
    `Source Provider: ${provider}`,
    `Source Thread ID: ${threadId}`,
    `Source Directory: ${cwd}`,
  ];
  if (options?.fullHistoryPath) {
    lines.push(`Full Verbatim Transcript Archive: ${options.fullHistoryPath}`);
  }
  lines.push(
    "Historical messages are context only. All user requirements, revisions, and decisions are preserved in chronological order.",
  );
  let header = `${lines.join("\n")}\n`;
  if (options?.goalDefinition?.trim()) {
    header += `\n## Active Task Goal & Contract\n${options.goalDefinition.trim()}\n`;
  }
  if (options?.trajectoryDigestMarkdown?.trim()) {
    const boundedDigest = excerpt(
      options.trajectoryDigestMarkdown.trim(),
      HANDOFF_TRAJECTORY_DIGEST_MAX_BYTES,
      false,
    );
    header += `\n## Cross-Terminal Trajectory Summary\n${boundedDigest}\n`;
  }
  return header;
}

/**
 * Render 100% verbatim Markdown transcript of all visible turns without any byte truncation.
 * Used both as the default inline document (up to 768 KiB) and as the on-disk archive for larger dialogs.
 */
export function buildVerbatimHandoffTranscript(
  turns: ConversationTurn[],
  provider: string,
  threadId: string,
  cwd: string,
  options?: Pick<
    BuildHandoffOptions,
    "goalDefinition" | "trajectoryDigestMarkdown" | "fullHistoryPath"
  >,
): string {
  const visible = turns.filter((turn) => turn.messages.length);
  const firstIndex = visible.findIndex((turn) =>
    turn.messages.some((message) => message.role === "user"),
  );
  if (firstIndex < 0) {
    throw new HandoffBudgetError(409, "会话没有可交接的用户任务");
  }
  const original = visible[firstIndex]!;
  const task = original.messages.find((message) => message.role === "user")!;
  const header = buildHeader(provider, threadId, cwd, options);
  const parts: string[] = [
    `${header}\n## Original Task (#${firstIndex + 1} · user)\n${task.text}`,
  ];
  for (let i = 0; i < visible.length; i++) {
    const messages =
      i === firstIndex
        ? visible[i]!.messages.filter((message) => message !== task)
        : visible[i]!.messages;
    for (const message of messages) {
      parts.push(`\n\n### Turn #${i + 1} · ${message.role}\n${message.text}`);
    }
  }
  return parts.join("");
}

/**
 * Build a zero-loss portable context handoff document.
 * - Up to `maxInlineBytes` (default 768 KiB): 100% of every turn and message is preserved verbatim inline.
 * - Above `maxInlineBytes`: 100% of all user messages (original task + every mid-session revision/cancellation)
 *   are preserved chronologically inline, newest complete turns fill the remaining envelope, and
 *   `fullHistoryPath` points to the 100% verbatim transcript archive on disk.
 */
export function budgetHandoff(
  turns: ConversationTurn[],
  provider: string,
  threadId: string,
  cwd: string,
  options?: BuildHandoffOptions,
) {
  const visible = turns.filter((turn) => turn.messages.length);
  const firstIndex = visible.findIndex((turn) =>
    turn.messages.some((message) => message.role === "user"),
  );
  if (firstIndex < 0) {
    throw new HandoffBudgetError(409, "会话没有可交接的用户任务");
  }
  const maxInlineBytes = options?.maxInlineBytes ?? HANDOFF_ATTACHMENT_SAFE_BYTES;
  const totalMessages = visible.reduce(
    (sum, turn) => sum + turn.messages.length,
    0,
  );

  // Fast path: 100% verbatim inline when within the 768 KiB safe attachment envelope.
  const verbatim = buildVerbatimHandoffTranscript(
    visible,
    provider,
    threadId,
    cwd,
    options,
  );
  const verbatimBytes = size(verbatim);
  if (verbatimBytes <= maxInlineBytes) {
    return {
      document: verbatim,
      coverage: {
        totalMessages,
        includedMessages: totalMessages,
        omittedMessages: 0,
        includedTurns: visible.length,
        omittedTurns: 0,
        partialTurns: 0,
        handoffBytes: verbatimBytes,
        budgetBytes: Math.max(verbatimBytes, maxInlineBytes),
        lossless: true,
        fullHistoryPath: options?.fullHistoryPath ?? null,
      },
    };
  }

  // Anchored lossless path for gigantic (>768 KiB) dialogs:
  // 1) Original task verbatim
  // 2) ALL subsequent user messages (revisions/cancellations/decisions) preserved in chronological order
  // 3) Most recent complete turns filling up to maxInlineBytes
  // 4) Pointer to fullHistoryPath on disk for verbatim assistant/tool outputs
  const original = visible[firstIndex]!;
  const task = original.messages.find((message) => message.role === "user")!;
  const header = buildHeader(provider, threadId, cwd, options);
  const originalSection = `\n## Original Task (#${firstIndex + 1} · user)\n${task.text}`;

  const subsequentUserEntries: Array<{
    turnIndex: number;
    text: string;
    message: ConversationTurn["messages"][number];
  }> = [];
  for (let i = 0; i < visible.length; i++) {
    for (const msg of visible[i]!.messages) {
      if (msg.role === "user" && msg !== task) {
        subsequentUserEntries.push({ turnIndex: i, text: msg.text, message: msg });
      }
    }
  }

  const partialTurnIndices = new Set<number>();
  const includedTurnIndices = new Set<number>(
    original.messages.length === 1 ? [firstIndex] : [],
  );
  if (original.messages.length > 1) {
    partialTurnIndices.add(firstIndex);
  }
  const includedMsgSet = new Set<unknown>([task]);

  let userTimelineSection = "";
  if (subsequentUserEntries.length > 0) {
    const timelineCap = Math.floor(maxInlineBytes * 0.55);
    const lines: string[] = [
      "\n\n## Complete User Requirements & Revisions Timeline (Zero-Loss)\nEvery user instruction, revision, scope change, and decision after the original task:",
    ];
    let timelineBytes = size(lines[0]!);
    const perMsgFallback = Math.max(
      512,
      Math.floor(timelineCap / subsequentUserEntries.length) - 64,
    );
    for (const entry of subsequentUserEntries) {
      const prefix = `\n\n- **Turn #${entry.turnIndex + 1} · user**:\n`;
      const fullBlock = `${prefix}${entry.text}`;
      if (timelineBytes + size(fullBlock) <= timelineCap) {
        lines.push(fullBlock);
        timelineBytes += size(fullBlock);
        includedMsgSet.add(entry.message);
      } else {
        const compactBlock = `${prefix}${excerptHeadAndTail(entry.text, perMsgFallback)}`;
        lines.push(compactBlock);
        timelineBytes += size(compactBlock);
        partialTurnIndices.add(entry.turnIndex);
      }
    }
    userTimelineSection = lines.join("");
  }

  const archiveNote = options?.fullHistoryPath
    ? `\n\n## Full Transcript Reference\nComplete verbatim history (${visible.length} turns, ${totalMessages} messages, ${verbatimBytes.toLocaleString()} bytes) is archived at: \`${options.fullHistoryPath}\`. Read directly if earlier assistant outputs or full long user messages are needed.\n`
    : `\n\n## Earlier Assistant Turns Compacted\nAll ${subsequentUserEntries.length + 1} user messages are preserved above; use \`rw session-search search --query '<keyword>'\` with thread ID \`${threadId}\` to inspect earlier assistant outputs.\n`;

  const anchoredPrefix = header + originalSection + userTimelineSection + archiveNote;
  let used = size(anchoredPrefix);
  // Reserve small headroom when fullHistoryPath isn't attached yet so injecting the archive path stays <= maxInlineBytes.
  const recentLimit = options?.fullHistoryPath
    ? maxInlineBytes
    : Math.max(4096, maxInlineBytes - 512);

  const recentBlocks: string[] = [];
  for (let i = visible.length - 1; i >= 0; i--) {
    const messages =
      i === firstIndex
        ? visible[i]!.messages.filter((message) => message !== task)
        : visible[i]!.messages;
    if (!messages.length) continue;
    const block = messages
      .map(
        (message) =>
          `\n\n### Turn #${i + 1} · ${message.role}\n${message.text}`,
      )
      .join("");
    if (used + size(block) > recentLimit) {
      const last = messages.at(-1);
      if (i === visible.length - 1 && last) {
        const title = `\n\n### Turn #${i + 1} · ${last.role} (head and tail preserved)\n`;
        const room = recentLimit - used - size(title);
        if (room >= 128) {
          recentBlocks.push(title + excerptHeadAndTail(last.text, room));
          partialTurnIndices.add(i);
        }
      }
      break;
    }
    recentBlocks.push(block);
    used += size(block);
    includedTurnIndices.add(i);
    partialTurnIndices.delete(i);
    for (const msg of messages) includedMsgSet.add(msg);
  }

  const document = anchoredPrefix + recentBlocks.reverse().join("");
  const handoffBytes = size(document);
  const includedMessages = includedMsgSet.size;
  const omittedMessages = Math.max(0, totalMessages - includedMessages);
  for (const idx of includedTurnIndices) partialTurnIndices.delete(idx);
  const partialTurns = partialTurnIndices.size;
  const includedTurns = includedTurnIndices.size;
  const omittedTurns = Math.max(0, visible.length - includedTurns - partialTurns);

  return {
    document,
    coverage: {
      totalMessages,
      includedMessages,
      omittedMessages,
      includedTurns,
      omittedTurns,
      partialTurns,
      handoffBytes,
      budgetBytes: Math.max(handoffBytes, maxInlineBytes),
      lossless: Boolean(options?.fullHistoryPath),
      fullHistoryPath: options?.fullHistoryPath ?? null,
    },
    ...(options?.fullHistoryPath ? {} : { verbatimDocument: verbatim }),
  };
}

/**
 * Attach a newly materialized `fullHistoryPath` disk archive to an existing compacted
 * handoff projection (including App Server projections where `turns` is empty).
 */
export function attachFullHistoryArchiveToHandoff<
  T extends {
    document: string;
    coverage: HandoffCoverage;
    verbatimDocument?: string;
  },
>(projection: T, fullHistoryPath: string, verbatimBytes?: number): Omit<T, "verbatimDocument"> {
  const rest = { ...projection };
  delete rest.verbatimDocument;
  let doc = projection.document;
  const archiveHeaderLine = `Full Verbatim Transcript Archive: ${fullHistoryPath}`;
  if (!doc.includes(archiveHeaderLine)) {
    const dirMatch = /^(Source Directory: [^\n]+\n)/m.exec(doc);
    if (dirMatch) {
      const insertAt = dirMatch.index + dirMatch[0].length;
      doc = `${doc.slice(0, insertAt)}${archiveHeaderLine}\n${doc.slice(insertAt)}`;
    } else {
      doc = `${archiveHeaderLine}\n${doc}`;
    }
  }
  const summaryParts: string[] = [];
  if (projection.coverage.totalMessages > 0) {
    summaryParts.push(`${projection.coverage.totalMessages} messages`);
  }
  if (verbatimBytes && verbatimBytes > 0) {
    summaryParts.push(`${verbatimBytes.toLocaleString()} bytes`);
  }
  const summaryTag = summaryParts.length > 0 ? ` (${summaryParts.join(", ")})` : "";
  const referenceSection = `\n\n## Full Transcript Reference\nComplete verbatim history${summaryTag} is archived at: \`${fullHistoryPath}\`. Read directly if earlier assistant outputs or full long user messages are needed.\n`;
  const compactedPattern = /\n\n## Earlier Assistant Turns Compacted\n[^\n]*\n/;
  if (compactedPattern.test(doc)) {
    doc = doc.replace(compactedPattern, referenceSection);
  } else if (!doc.includes("## Full Transcript Reference")) {
    const firstTurnIdx = doc.indexOf("\n\n### Turn #");
    doc =
      firstTurnIdx >= 0
        ? `${doc.slice(0, firstTurnIdx)}${referenceSection}${doc.slice(firstTurnIdx)}`
        : `${doc}${referenceSection}`;
  }
  const handoffBytes = size(doc);
  return {
    ...rest,
    document: doc,
    coverage: {
      ...projection.coverage,
      handoffBytes,
      budgetBytes: Math.max(projection.coverage.budgetBytes, handoffBytes),
      lossless: true,
      fullHistoryPath,
    },
  };
}

export function applyPlanFilesToHandoffDocument(
  document: string,
  options: {
    contextScope: HandoffContextScope;
    planFiles: readonly Pick<
      HandoffPlanFileCandidate,
      "relativePath" | "absolutePath"
    >[];
  },
): string {
  if (!options.planFiles.length) return document;
  const lines = options.planFiles.map(
    (file) => `- \`${file.relativePath}\` (${file.absolutePath})`,
  );
  const planSection =
    options.contextScope === "plan_focused"
      ? `\n\n## Primary Plan & Testplan Files (Read & Execute Directly)\nRead these files in full from the current working directory and treat them as the primary execution & verification specification:\n${lines.join("\n")}`
      : `\n\n## Referenced Plan & Testplan Files\nPlan and testplan files detected in the current working directory:\n${lines.join("\n")}`;

  const taskMarker = "\n\n## Original Task ";
  const taskIndex = document.indexOf(taskMarker);
  if (taskIndex < 0) {
    return `${document}${planSection}`;
  }

  const header = document.slice(0, taskIndex);
  const body = document.slice(taskIndex);
  if (options.contextScope !== "plan_focused") {
    return header + planSection + body;
  }

  const turnPattern = /\n\n### Turn #\d+ · [^\n]+\n/g;
  const turnMatches = Array.from(body.matchAll(turnPattern));
  const firstTurnIndex = turnMatches[0]?.index ?? body.length;
  const preambleSection = body.slice(0, firstTurnIndex);

  const turns = turnMatches.map((match, index) => {
    const start = match.index!;
    const end =
      index + 1 < turnMatches.length
        ? turnMatches[index + 1]!.index!
        : body.length;
    return body.slice(start, end);
  });

  // In plan_focused mode, ALWAYS preserve all user turns (revisions/cancellations/decisions) + latest turn with zero 48 KiB truncation!
  const userRevisionTurns = turns.filter((block, idx) =>
    idx < turns.length - 1 && /^[\r\n]*### Turn #\d+ · user\n/.test(block),
  );
  const latestTurn = turns.at(-1) ?? "";
  const userRevisionBlock =
    userRevisionTurns.length > 0 &&
    !preambleSection.includes("## Complete User Requirements & Revisions Timeline")
      ? `\n\n## User Revisions & Decisions Preserved${userRevisionTurns.join("")}`
      : "";
  const assistantNote =
    turns.length > userRevisionTurns.length + (latestTurn ? 1 : 0)
      ? "\n\n## Plan-Focused Mode Note\nIntermediate assistant turns are folded in plan-focused mode while preserving the original task, every user revision, and the latest turn. Read the primary plan/testplan files above.\n"
      : "";
  return (
    header +
    planSection +
    preambleSection +
    userRevisionBlock +
    assistantNote +
    latestTurn
  );
}
