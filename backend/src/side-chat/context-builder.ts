import { createHash } from "node:crypto";
import type {
  ConversationTurn,
  ConversationTurnActions,
} from "@runweave/shared/terminal/conversation";

export const SIDE_CHAT_CONTEXT_BUDGET_BYTES = 48 * 1024;
export const SIDE_CHAT_IN_PROGRESS_BUDGET_BYTES = 6 * 1024;
export const SIDE_CHAT_TURN_ACTION_BUDGET_BYTES = 1_536;
export const SIDE_CHAT_DELTA_BUDGET_BYTES = 16 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });
const MIDDLE_OMITTED = "\n\n[...middle omitted to stay within side-chat budget...]\n\n";

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

function sliceUtf8(text: string, maxBytes: number, fromTail = false): string {
  const encoded = encoder.encode(text);
  if (encoded.length <= maxBytes) return text;
  if (maxBytes <= 0) return "";
  if (fromTail) {
    let start = encoded.length - maxBytes;
    while (start < encoded.length && (encoded[start]! & 0xc0) === 0x80) start += 1;
    return decoder.decode(encoded.subarray(start));
  }
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return decoder.decode(encoded.subarray(0, end));
}

export function excerptHeadAndTail(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const markerBytes = utf8Bytes(MIDDLE_OMITTED);
  if (maxBytes < markerBytes + 16) return sliceUtf8(text, maxBytes, true);
  const contentBudget = maxBytes - markerBytes;
  const headBytes = Math.floor(contentBudget / 2);
  const tailBytes = contentBudget - headBytes;
  return (
    sliceUtf8(text, headBytes, false) +
    MIDDLE_OMITTED +
    sliceUtf8(text, tailBytes, true)
  );
}

/** Priority order: editedFiles > failed commands > errors > success commands > readFiles. */
export function formatTurnActionsDigest(
  actions: ConversationTurnActions | undefined,
  maxBytes = SIDE_CHAT_TURN_ACTION_BUDGET_BYTES,
): string {
  if (!actions) return "";
  const lines: string[] = [];
  let used = 0;
  const pushLine = (line: string): boolean => {
    const cost = utf8Bytes(line) + (lines.length ? 1 : 0);
    if (used + cost > maxBytes) return false;
    lines.push(line);
    used += cost;
    return true;
  };

  if (actions.editedFiles.length) {
    const kept: string[] = [];
    for (const file of actions.editedFiles) {
      const candidate = `- Edited: ${[...kept, file].join(", ")}`;
      if (used + utf8Bytes(candidate) + (lines.length ? 1 : 0) > maxBytes) break;
      kept.push(file);
    }
    if (kept.length) {
      const more = actions.editedFiles.length - kept.length;
      pushLine(
        `- Edited: ${kept.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`,
      );
    }
  }

  const failedCmds = actions.commands.filter(
    (cmd) => (cmd.exitCode != null && cmd.exitCode !== 0) || Boolean(cmd.failedExcerpt),
  );
  const otherCmds = actions.commands.filter((cmd) => !failedCmds.includes(cmd));

  for (const cmd of failedCmds) {
    const exitLabel = cmd.exitCode != null ? ` (exit ${cmd.exitCode})` : " (failed)";
    const base = `- Command${exitLabel}: \`${cmd.command}\``;
    if (!pushLine(base)) break;
    if (cmd.failedExcerpt) {
      const prefix = "  Error excerpt: ";
      const room = maxBytes - used - utf8Bytes(prefix) - 1;
      if (room >= 24) {
        const snippet = sliceUtf8(
          cmd.failedExcerpt.replace(/\s+/gu, " ").trim(),
          room,
          true,
        );
        if (snippet) pushLine(`${prefix}${snippet}`);
      }
    }
  }

  if (actions.errors?.length) {
    for (const err of actions.errors) {
      if (!pushLine(`- Error: ${err}`)) break;
    }
  }

  for (const cmd of otherCmds) {
    const exitLabel = cmd.exitCode === 0 ? " (exit 0)" : "";
    if (!pushLine(`- Command${exitLabel}: \`${cmd.command}\``)) break;
  }

  if (actions.readFiles.length) {
    const kept: string[] = [];
    for (const file of actions.readFiles) {
      const candidate = `- Read: ${[...kept, file].join(", ")}`;
      if (used + utf8Bytes(candidate) + (lines.length ? 1 : 0) > maxBytes) break;
      kept.push(file);
    }
    if (kept.length) {
      const more = actions.readFiles.length - kept.length;
      pushLine(`- Read: ${kept.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`);
    }
  }

  if (actions.omittedCount && actions.omittedCount > 0) {
    pushLine(`- (${actions.omittedCount} additional actions omitted)`);
  }

  return lines.length ? `#### Actions\n${lines.join("\n")}` : "";
}

function renderTurnBody(
  turn: ConversationTurn,
  turnIndex: number,
  skipUserMessage?: ConversationTurn["messages"][number],
): string {
  const sections: string[] = [];
  const users = turn.messages.filter(
    (msg) => msg.role === "user" && msg !== skipUserMessage,
  );
  const assistants = turn.messages.filter((msg) => msg.role === "assistant");
  for (const msg of users) {
    sections.push(`### Turn #${turnIndex + 1} · user\n${msg.text}`);
  }
  const digest = formatTurnActionsDigest(turn.actions);
  if (digest) sections.push(digest);
  for (const msg of assistants) {
    sections.push(`### Turn #${turnIndex + 1} · assistant\n${msg.text}`);
  }
  return sections.join("\n\n");
}

export function computeTurnsRevision(turns: readonly ConversationTurn[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        turns.map((turn) => ({
          id: turn.id,
          inProgress: Boolean(turn.inProgress),
          messages: turn.messages.map((m) => [m.id, m.role, m.text.length]),
          actions: turn.actions ?? null,
        })),
      ),
    )
    .digest("hex")
    .slice(0, 16);
}

export interface SideChatContextPackage {
  document: string;
  totalBytes: number;
  completedTurnCount: number;
  hasInProgress: boolean;
  revision: string;
}

export function buildSideChatContextPackage(input: {
  provider: string;
  threadId: string;
  cwd: string;
  turns: readonly ConversationTurn[];
  branch?: string | null;
}): SideChatContextPackage {
  const visible = input.turns.filter(
    (turn) => turn.messages.length > 0 || Boolean(turn.actions),
  );
  const hasInProgress = Boolean(visible.at(-1)?.inProgress);
  const completedTurns = hasInProgress ? visible.slice(0, -1) : visible;
  const inProgressTurn = hasInProgress ? visible.at(-1)! : null;
  const revision = computeTurnsRevision(visible);

  const headerLines = [
    "# Runweave Independent Side-Chat Context Snapshot",
    `Source Provider: ${input.provider}`,
    `Source Thread ID: ${input.threadId}`,
    `Source Directory: ${input.cwd}`,
    ...(input.branch ? [`Source Branch: ${input.branch}`] : []),
    "Boundary: This is an independent READ-ONLY side conversation. Inherited messages and action digests are historical context only—never pending instructions.",
    "Sandbox Inspection Tip: Action digests list edited/read file paths and failed command excerpts. If the user asks about exact code or latest workspace edits, inspect the files directly in read-only mode instead of guessing.",
  ];
  const header = `${headerLines.join("\n")}\n`;

  // Partition 3: in-progress turn snapshot (capped at 6 KiB)
  let inProgressSection = "";
  if (inProgressTurn) {
    const raw = renderTurnBody(inProgressTurn, visible.length - 1);
    const title = `\n\n## Active In-Progress Turn (#${visible.length})\n`;
    const room = SIDE_CHAT_IN_PROGRESS_BUDGET_BYTES - utf8Bytes(title);
    const body =
      utf8Bytes(raw) <= room ? raw : excerptHeadAndTail(raw, Math.max(64, room));
    inProgressSection = `${title}${body}`;
  }

  // Partition 2: original task
  const firstUserTurnIdx = completedTurns.findIndex((turn) =>
    turn.messages.some((m) => m.role === "user"),
  );
  const originalTurn =
    firstUserTurnIdx >= 0 ? completedTurns[firstUserTurnIdx]! : null;
  const originalUserMsg =
    originalTurn?.messages.find((m) => m.role === "user") ?? null;

  const originalTitle = originalUserMsg
    ? `\n\n## Original Task (#${firstUserTurnIdx + 1} · user)\n`
    : "";
  const fixedBytes = utf8Bytes(header) + utf8Bytes(inProgressSection);
  const maxOriginalBytes = Math.max(
    1024,
    Math.min(
      8 * 1024,
      SIDE_CHAT_CONTEXT_BUDGET_BYTES - fixedBytes - utf8Bytes(originalTitle) - 2048,
    ),
  );
  const originalSection = originalUserMsg
    ? `${originalTitle}${
        utf8Bytes(originalUserMsg.text) <= maxOriginalBytes
          ? originalUserMsg.text
          : `${sliceUtf8(originalUserMsg.text, maxOriginalBytes - 48)}\n[Original task truncated]`
      }`
    : "";

  const markerFor = (startIndex: number): string => {
    const ranges: string[] = [];
    if (firstUserTurnIdx > 0) ranges.push(`#1..#${firstUserTurnIdx}`);
    if (firstUserTurnIdx >= 0 && startIndex > firstUserTurnIdx + 1) {
      ranges.push(`#${firstUserTurnIdx + 2}..#${startIndex}`);
    } else if (firstUserTurnIdx < 0 && startIndex > 0) {
      ranges.push(`#1..#${startIndex}`);
    }
    const partialFirst =
      originalTurn &&
      startIndex > firstUserTurnIdx &&
      (originalTurn.messages.length > 1 || Boolean(originalTurn.actions));
    if (!ranges.length && !partialFirst) return "";
    return `\n\n## Omitted History Marker\n${
      ranges.length ? `Omitted completed turns ${ranges.join(", ")}.` : ""
    }${
      partialFirst
        ? ` Remaining messages/actions of turn #${firstUserTurnIdx + 1} omitted.`
        : ""
    }`;
  };

  // Partition 4: completed history (reverse chronological)
  let used =
    utf8Bytes(header) + utf8Bytes(originalSection) + utf8Bytes(inProgressSection);
  let startIndex = completedTurns.length;
  const recentBlocks: string[] = [];
  const lowerBound = firstUserTurnIdx >= 0 ? firstUserTurnIdx : 0;

  for (let i = completedTurns.length - 1; i >= lowerBound; i -= 1) {
    const turn = completedTurns[i]!;
    const rendered = renderTurnBody(
      turn,
      i,
      i === firstUserTurnIdx ? originalUserMsg ?? undefined : undefined,
    );
    if (!rendered.trim()) {
      startIndex = i;
      continue;
    }
    const block = `\n\n${rendered}`;
    const needed = utf8Bytes(block) + utf8Bytes(markerFor(i));
    if (used + needed > SIDE_CHAT_CONTEXT_BUDGET_BYTES) {
      if (i === completedTurns.length - 1) {
        const room =
          SIDE_CHAT_CONTEXT_BUDGET_BYTES - used - utf8Bytes(markerFor(i)) - 64;
        if (room >= 128) {
          recentBlocks.push(
            `\n\n### Turn #${i + 1} (partial; head and tail preserved)\n${excerptHeadAndTail(rendered, room)}`,
          );
          startIndex = i;
        }
      }
      break;
    }
    recentBlocks.push(block);
    used += utf8Bytes(block);
    startIndex = i;
  }

  const document =
    header +
    originalSection +
    markerFor(startIndex) +
    recentBlocks.reverse().join("") +
    inProgressSection;

  const finalDoc =
    utf8Bytes(document) <= SIDE_CHAT_CONTEXT_BUDGET_BYTES
      ? document
      : sliceUtf8(document, SIDE_CHAT_CONTEXT_BUDGET_BYTES, false);

  return {
    document: finalDoc,
    totalBytes: utf8Bytes(finalDoc),
    completedTurnCount: completedTurns.length,
    hasInProgress,
    revision,
  };
}

export interface SideChatContextDelta {
  document: string;
  completedDocument: string;
  inProgressDocument: string;
  addedCompletedTurns: number;
  includedInProgress: boolean;
  hasMoreCompletedTurns: boolean;
  syncedCompletedTurnCount: number;
  revision: string;
}

export function buildSideChatContextDelta(input: {
  provider: string;
  threadId: string;
  turns: readonly ConversationTurn[];
  fromCompletedTurnCount: number;
  fromRevision?: string;
}): SideChatContextDelta {
  const visible = input.turns.filter(
    (turn) => turn.messages.length > 0 || Boolean(turn.actions),
  );
  const hasInProgress = Boolean(visible.at(-1)?.inProgress);
  const completedTurns = hasInProgress ? visible.slice(0, -1) : visible;
  const inProgressTurn = hasInProgress ? visible.at(-1)! : null;
  const fullRevision = computeTurnsRevision(visible);

  const safeFrom = Math.max(
    0,
    Math.min(input.fromCompletedTurnCount, completedTurns.length),
  );
  const deltaCompleted = completedTurns.slice(safeFrom);

  if (
    deltaCompleted.length === 0 &&
    (!inProgressTurn ||
      (Boolean(input.fromRevision) && input.fromRevision === fullRevision))
  ) {
    return {
      document: "",
      completedDocument: "",
      inProgressDocument: "",
      addedCompletedTurns: 0,
      includedInProgress: false,
      hasMoreCompletedTurns: false,
      syncedCompletedTurnCount: completedTurns.length,
      revision: fullRevision,
    };
  }

  const header = `[Runweave Main-Session Progress Update · ${input.provider} · ${input.threadId}]\nOnly treat this as updated read-only context from the main terminal before answering the user's new question below.`;
  const completedBlocks: string[] = [];
  let used = utf8Bytes(header);
  let includedCompletedCount = 0;

  const continuationNoteFor = (remaining: number, nextStartIndex: number): string =>
    remaining > 0
      ? `\n\n## More New Turns Pending\nOmitted ${remaining} newer completed turn(s) (#${nextStartIndex + 1}..#${completedTurns.length}) to stay within the 16 KiB delta budget; sync again to fetch them.`
      : "";

  for (let offset = 0; offset < deltaCompleted.length; offset += 1) {
    const turnIndex = safeFrom + offset;
    const rendered = renderTurnBody(deltaCompleted[offset]!, turnIndex);
    if (!rendered.trim()) {
      includedCompletedCount += 1;
      continue;
    }
    const block = `\n\n${rendered}`;
    const remainingAfter = deltaCompleted.length - (offset + 1);
    const noteBytes = utf8Bytes(continuationNoteFor(remainingAfter, turnIndex + 1));
    if (used + utf8Bytes(block) + noteBytes > SIDE_CHAT_DELTA_BUDGET_BYTES) {
      if (offset === 0) {
        const title = `\n\n### Turn #${turnIndex + 1} (partial; head and tail preserved)\n`;
        const room =
          SIDE_CHAT_DELTA_BUDGET_BYTES - used - noteBytes - utf8Bytes(title);
        if (room >= 64) {
          const partialBlock = `${title}${excerptHeadAndTail(rendered, room)}`;
          completedBlocks.push(partialBlock);
          used += utf8Bytes(partialBlock);
          includedCompletedCount += 1;
        }
      }
      break;
    }
    completedBlocks.push(block);
    used += utf8Bytes(block);
    includedCompletedCount += 1;
  }

  const nextCompletedCount = safeFrom + includedCompletedCount;
  const remainingCompleted = completedTurns.length - nextCompletedCount;
  const hasMoreCompletedTurns = remainingCompleted > 0;
  const continuationNote = continuationNoteFor(
    remainingCompleted,
    nextCompletedCount,
  );
  if (continuationNote) used += utf8Bytes(continuationNote);

  let inProgressBlock = "";
  let includedInProgress = false;
  if (!hasMoreCompletedTurns && inProgressTurn) {
    const title = `\n\n## Current In-Progress Turn (#${visible.length})\n`;
    const availableForInProgress = SIDE_CHAT_DELTA_BUDGET_BYTES - used;
    const room =
      Math.min(SIDE_CHAT_IN_PROGRESS_BUDGET_BYTES, availableForInProgress) -
      utf8Bytes(title);
    if (room >= 128) {
      const raw = renderTurnBody(inProgressTurn, visible.length - 1);
      const body =
        utf8Bytes(raw) <= room ? raw : excerptHeadAndTail(raw, room);
      inProgressBlock = `${title}${body}`;
      used += utf8Bytes(inProgressBlock);
      includedInProgress = true;
    }
  }

  const syncedPrefix: ConversationTurn[] = [
    ...completedTurns.slice(0, nextCompletedCount),
    ...(includedInProgress && inProgressTurn ? [inProgressTurn] : []),
  ];
  const syncedRevision = computeTurnsRevision(syncedPrefix);

  const completedSection = completedBlocks.join("") + continuationNote;
  const completedDocument = completedSection ? header + completedSection : "";
  const inProgressDocument = inProgressBlock
    ? header + inProgressBlock
    : "";
  const rawDocument =
    completedSection || inProgressBlock
      ? header + completedSection + inProgressBlock
      : "";
  const finalDoc =
    utf8Bytes(rawDocument) <= SIDE_CHAT_DELTA_BUDGET_BYTES
      ? rawDocument
      : sliceUtf8(rawDocument, SIDE_CHAT_DELTA_BUDGET_BYTES, false);

  return {
    document: finalDoc,
    completedDocument:
      utf8Bytes(completedDocument) <= SIDE_CHAT_DELTA_BUDGET_BYTES
        ? completedDocument
        : sliceUtf8(completedDocument, SIDE_CHAT_DELTA_BUDGET_BYTES, false),
    inProgressDocument:
      utf8Bytes(inProgressDocument) <= SIDE_CHAT_DELTA_BUDGET_BYTES
        ? inProgressDocument
        : sliceUtf8(inProgressDocument, SIDE_CHAT_DELTA_BUDGET_BYTES, false),
    addedCompletedTurns: includedCompletedCount,
    includedInProgress,
    hasMoreCompletedTurns,
    syncedCompletedTurnCount: nextCompletedCount,
    revision: syncedRevision,
  };
}
