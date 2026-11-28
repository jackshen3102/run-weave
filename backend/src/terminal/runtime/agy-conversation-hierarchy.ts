import { createRequire } from "node:module";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import type { TerminalSessionStore } from "../store/store";
import {
  toPersistedPanel,
  type TerminalPanelRecord,
  type TerminalSessionRecord,
} from "../manager/records";

const require = createRequire(import.meta.url);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_HIERARCHY_DEPTH = 16;

export interface AgyConversationHierarchy {
  isSubagent: boolean;
  parentConversationId: string | null;
  rootConversationId: string;
}

function openReadonlySqlite(file: string): Database.Database | null {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const Driver = require(
      process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR ?? "better-sqlite3",
    ) as typeof Database;
    return new Driver(file, {
      readonly: true,
      fileMustExist: true,
      nativeBinding: process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING,
    });
  } catch {
    return null;
  }
}

function findFsParentConversationId(
  brainDirectory: string,
  conversationId: string,
): string | null {
  const messagesDir = path.join(
    brainDirectory,
    conversationId,
    ".system_generated",
    "messages",
  );
  try {
    const entries = readdirSync(messagesDir, { withFileTypes: true });
    let checked = 0;
    for (const entry of entries) {
      if (checked >= 20) break;
      if (
        !entry.isFile() ||
        !entry.name.endsWith(".json") ||
        entry.name === "read.json"
      ) {
        continue;
      }
      checked += 1;
      const msgPath = path.join(messagesDir, entry.name);
      const stat = lstatSync(msgPath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(msgPath, "utf8"));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const record = parsed as Record<string, unknown>;
      const sender =
        typeof record.sender === "string" ? record.sender.trim() : "";
      if (!sender || sender === conversationId || !UUID_PATTERN.test(sender)) {
        continue;
      }
      if (
        typeof record.recipient === "string" &&
        record.recipient.trim() !== conversationId
      ) {
        continue;
      }
      const subagentRegPath = path.join(
        brainDirectory,
        sender,
        ".system_generated",
        "subagents",
        `${conversationId}.json`,
      );
      try {
        const regStat = lstatSync(subagentRegPath);
        if (regStat.isFile() && !regStat.isSymbolicLink()) return sender;
      } catch {
        // Not registered as a subagent of this sender.
      }
    }
  } catch {
    // Missing or unreadable messages directory.
  }
  return null;
}

/**
 * Resolve whether an AGY conversation ID belongs to a subagent and walk up to
 * its root conversation ID using AGY's native conversation_summaries.db with a
 * pure-filesystem fallback on `.system_generated/messages` + `subagents/`.
 */
export function resolveAgyConversationHierarchy(
  conversationId: string,
  explicitConfigDirectory?: string,
): AgyConversationHierarchy {
  const normalized = conversationId.trim();
  const fallback: AgyConversationHierarchy = {
    isSubagent: false,
    parentConversationId: null,
    rootConversationId: normalized,
  };
  if (!UUID_PATTERN.test(normalized)) return fallback;

  let configDirectory = explicitConfigDirectory;
  if (!configDirectory) {
    try {
      configDirectory = resolveAgyConfiguration().configDirectory;
    } catch {
      return fallback;
    }
  }
  const brainDirectory = path.join(configDirectory, "brain");
  const dbPath = path.join(configDirectory, "conversation_summaries.db");
  const db = openReadonlySqlite(dbPath);
  try {
    const query = db
      ? db.prepare(
          "SELECT parent_conversation_id, nesting_depth FROM conversation_summaries WHERE conversation_id = ?",
        )
      : null;
    const lookupParent = (
      id: string,
    ): { parentId: string | null; isSubagent: boolean } => {
      if (query) {
        try {
          const row = query.get(id) as
            | {
                parent_conversation_id?: unknown;
                nesting_depth?: unknown;
              }
            | undefined;
          if (row) {
            const rawParent =
              typeof row.parent_conversation_id === "string"
                ? row.parent_conversation_id.trim()
                : "";
            const parentId =
              rawParent && rawParent !== id && UUID_PATTERN.test(rawParent)
                ? rawParent
                : null;
            const depth =
              typeof row.nesting_depth === "number" ? row.nesting_depth : 0;
            if (parentId || depth > 0) {
              return {
                parentId: parentId ?? findFsParentConversationId(brainDirectory, id),
                isSubagent: true,
              };
            }
          }
        } catch {
          // Fall back to filesystem check if schema differs or DB is busy.
        }
      }
      const fsParent = findFsParentConversationId(brainDirectory, id);
      return { parentId: fsParent, isSubagent: Boolean(fsParent) };
    };

    const first = lookupParent(normalized);
    if (!first.isSubagent) return fallback;
    let current = first.parentId ?? normalized;
    const visited = new Set<string>([normalized]);
    let steps = 0;
    while (
      first.parentId &&
      !visited.has(current) &&
      steps < MAX_HIERARCHY_DEPTH
    ) {
      visited.add(current);
      steps += 1;
      const next = lookupParent(current);
      if (!next.parentId || visited.has(next.parentId)) break;
      current = next.parentId;
    }
    return {
      isSubagent: true,
      parentConversationId: first.parentId,
      rootConversationId: current,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors on read-only handle.
    }
  }
}

/**
 * Heal persisted AGY session/panel bindings that were previously captured
 * from a subagent conversation back to the root conversation ID.
 */
export async function repairPersistedAgySubagentBindings(
  sessions: Iterable<TerminalSessionRecord>,
  panels: Iterable<TerminalPanelRecord>,
  sessionStore: TerminalSessionStore,
  explicitConfigDirectory?: string,
): Promise<void> {
  const resolveRoot = (threadId: string | undefined): string | null => {
    if (!threadId) return null;
    const hierarchy = resolveAgyConversationHierarchy(
      threadId,
      explicitConfigDirectory,
    );
    return hierarchy.isSubagent && hierarchy.rootConversationId !== threadId
      ? hierarchy.rootConversationId
      : null;
  };
  const rewriteTranscriptPath = (
    transcriptPath: string | undefined,
    subagentId: string,
    rootId: string,
  ): string | undefined =>
    transcriptPath ? transcriptPath.replace(subagentId, rootId) : undefined;

  for (const session of sessions) {
    let threadChanged = false;
    let lastThreadChanged = false;
    const agyRoot = resolveRoot(session.agy?.conversationId);
    if (agyRoot && session.agy) {
      const prevId = session.agy.conversationId;
      session.agy = {
        ...session.agy,
        conversationId: agyRoot,
        ...(session.agy.transcriptPath
          ? {
              transcriptPath: rewriteTranscriptPath(
                session.agy.transcriptPath,
                prevId,
                agyRoot,
              ),
            }
          : {}),
      };
      threadChanged = true;
    }
    const activeRoot =
      session.threadProvider === "agy" ? resolveRoot(session.threadId) : null;
    if (activeRoot) {
      session.threadId = activeRoot;
      threadChanged = true;
    }
    const lastRoot =
      session.lastThreadProvider === "agy"
        ? resolveRoot(session.lastThreadId)
        : null;
    if (lastRoot) {
      if (session.latestReply?.threadId === session.lastThreadId) {
        session.latestReply = undefined;
      }
      session.lastThreadId = lastRoot;
      lastThreadChanged = true;
    }
    if (threadChanged) {
      await sessionStore.updateSessionThreadId({
        terminalSessionId: session.id,
        threadId: session.threadId ?? null,
        provider: session.threadProvider ?? null,
        ...(session.agy ? { agy: session.agy } : {}),
      });
    }
    if (lastThreadChanged && session.lastThreadId) {
      await sessionStore.updateSessionLastThread({
        terminalSessionId: session.id,
        threadId: session.lastThreadId,
        provider: "agy",
        status: session.lastThreadStatus ?? "idle",
        updatedAt: (session.lastThreadUpdatedAt ?? new Date()).toISOString(),
      });
    }
  }

  for (const panel of panels) {
    let changed = false;
    const agyRoot = resolveRoot(panel.agy?.conversationId);
    if (agyRoot && panel.agy) {
      const prevId = panel.agy.conversationId;
      panel.agy = {
        ...panel.agy,
        conversationId: agyRoot,
        ...(panel.agy.transcriptPath
          ? {
              transcriptPath: rewriteTranscriptPath(
                panel.agy.transcriptPath,
                prevId,
                agyRoot,
              ),
            }
          : {}),
      };
      changed = true;
    }
    const activeRoot =
      panel.threadProvider === "agy" ? resolveRoot(panel.threadId) : null;
    if (activeRoot) {
      panel.threadId = activeRoot;
      changed = true;
    }
    const lastRoot =
      panel.lastThreadProvider === "agy"
        ? resolveRoot(panel.lastThreadId)
        : null;
    if (lastRoot) {
      if (panel.latestReply?.threadId === panel.lastThreadId) {
        panel.latestReply = undefined;
      }
      panel.lastThreadId = lastRoot;
      changed = true;
    }
    if (changed) {
      await sessionStore.upsertPanel({ panel: toPersistedPanel(panel) });
    }
  }
}
