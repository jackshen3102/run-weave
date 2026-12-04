import type { ConversationTurnActions } from "@runweave/shared/terminal/conversation";

export const DEFAULT_TURN_ACTION_BUDGET_BYTES = 1_536;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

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

/** Priority order: editedFiles > failed commands > errors > success commands > readFiles. */
export function formatTurnActionsDigest(
  actions: ConversationTurnActions | undefined,
  maxBytes = DEFAULT_TURN_ACTION_BUDGET_BYTES,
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
    if (cmd.outputExcerpt) {
      const prefix = "  Output tail: ";
      const room = maxBytes - used - utf8Bytes(prefix) - 1;
      if (room >= 24) {
        const snippet = sliceUtf8(
          cmd.outputExcerpt.replace(/\s+/gu, " ").trim(),
          room,
          true,
        );
        if (snippet) pushLine(`${prefix}${snippet}`);
      }
    }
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
