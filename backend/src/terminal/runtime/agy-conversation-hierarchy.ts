import { createRequire } from "node:module";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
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
  depth?: number;
  source?: "db" | "fs" | "reverse_panel" | "none";
}

function openReadonlySqlite(file: string): Database.Database | null {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const configuredPkg = process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR;
    const configuredBinding = process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING;
    const Driver = require(
      configuredPkg && existsSync(configuredPkg)
        ? configuredPkg
        : "better-sqlite3",
    ) as typeof Database;
    return new Driver(file, {
      readonly: true,
      fileMustExist: true,
      nativeBinding:
        configuredBinding && existsSync(configuredBinding)
          ? configuredBinding
          : undefined,
    });
  } catch {
    return null;
  }
}

function hasSubagentRegistration(
  brainDirectory: string,
  parentId: string,
  childId: string,
): boolean {
  if (!parentId || parentId === childId || !UUID_PATTERN.test(parentId)) {
    return false;
  }
  const subagentRegPath = path.join(
    brainDirectory,
    parentId,
    ".system_generated",
    "subagents",
    `${childId}.json`,
  );
  try {
    const regStat = lstatSync(subagentRegPath);
    return regStat.isFile() && !regStat.isSymbolicLink();
  } catch {
    return false;
  }
}

function findFsParentConversationId(
  brainDirectory: string,
  conversationId: string,
  candidateParentId?: string,
): string | null {
  if (
    candidateParentId &&
    hasSubagentRegistration(brainDirectory, candidateParentId, conversationId)
  ) {
    return candidateParentId;
  }
  const messagesDir = path.join(
    brainDirectory,
    conversationId,
    ".system_generated",
    "messages",
  );
  try {
    const entries = readdirSync(messagesDir, { withFileTypes: true });
    const candidates: Array<{ msgPath: string; orderTime: number }> = [];
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !entry.name.endsWith(".json") ||
        entry.name === "read.json"
      ) {
        continue;
      }
      const msgPath = path.join(messagesDir, entry.name);
      try {
        const stat = lstatSync(msgPath);
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 1024 * 1024) {
          candidates.push({
            msgPath,
            orderTime: stat.birthtimeMs || stat.mtimeMs,
          });
        }
      } catch {
        continue;
      }
    }
    candidates.sort((a, b) => a.orderTime - b.orderTime);
    for (const { msgPath } of candidates.slice(0, 500)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(msgPath, "utf8"));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const record = parsed as Record<string, unknown>;
      if (
        typeof record.recipient === "string" &&
        record.recipient.trim() !== conversationId
      ) {
        continue;
      }
      const sender =
        typeof record.sender === "string" ? record.sender.trim() : "";
      if (hasSubagentRegistration(brainDirectory, sender, conversationId)) {
        return sender;
      }
      const sourceMetadata =
        record.sourceMetadata && typeof record.sourceMetadata === "object"
          ? (record.sourceMetadata as Record<string, unknown>)
          : null;
      const metaParent =
        typeof sourceMetadata?.conversationId === "string"
          ? sourceMetadata.conversationId.trim()
          : "";
      if (hasSubagentRegistration(brainDirectory, metaParent, conversationId)) {
        return metaParent;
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
  candidateParentId?: string,
): AgyConversationHierarchy {
  const normalized = conversationId.trim();
  const fallback: AgyConversationHierarchy = {
    isSubagent: false,
    parentConversationId: null,
    rootConversationId: normalized,
    depth: 0,
    source: "none",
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
  const normalizedCandidateParent = candidateParentId?.trim() || undefined;
  const dbPath = path.join(configDirectory, "conversation_summaries.db");
  const db = openReadonlySqlite(dbPath);
  try {
    let summaryQuery: Database.Statement | null = null;
    let parentTableQuery: Database.Statement | null = null;
    if (db) {
      try {
        summaryQuery = db.prepare(
          "SELECT parent_conversation_id, nesting_depth, source, group_id FROM conversation_summaries WHERE conversation_id = ?",
        );
      } catch {
        try {
          summaryQuery = db.prepare(
            "SELECT parent_conversation_id, nesting_depth FROM conversation_summaries WHERE conversation_id = ?",
          );
        } catch {
          summaryQuery = null;
        }
      }
      try {
        parentTableQuery = db.prepare(
          "SELECT parent_id FROM conversation_parents WHERE conversation_id = ?",
        );
      } catch {
        parentTableQuery = null;
      }
    }
    const lookupParent = (
      id: string,
      hintParentId?: string,
    ): { parentId: string | null; isSubagent: boolean; source: "db" | "fs" | "reverse_panel" | "none" } => {
      if (hintParentId && hasSubagentRegistration(brainDirectory, hintParentId, id)) {
        return { parentId: hintParentId, isSubagent: true, source: "reverse_panel" };
      }
      if (summaryQuery) {
        try {
          const row = summaryQuery.get(id) as
            | {
                parent_conversation_id?: unknown;
                nesting_depth?: unknown;
                source?: unknown;
                group_id?: unknown;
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
            const rowSource =
              typeof row.source === "string" ? row.source.trim().toLowerCase() : "";
            const isSwarmWorker =
              rowSource.includes("swarm") || rowSource.includes("subagent");
            if (parentId || depth > 0 || isSwarmWorker) {
              return {
                parentId:
                  parentId ??
                  findFsParentConversationId(brainDirectory, id, hintParentId),
                isSubagent: true,
                source: "db",
              };
            }
          }
        } catch {
          // Fall back to conversation_parents / filesystem check.
        }
      }
      if (parentTableQuery) {
        try {
          const row = parentTableQuery.get(id) as
            | { parent_id?: unknown }
            | undefined;
          const rawParent =
            typeof row?.parent_id === "string" ? row.parent_id.trim() : "";
          if (rawParent && rawParent !== id && UUID_PATTERN.test(rawParent)) {
            return { parentId: rawParent, isSubagent: true, source: "db" };
          }
        } catch {
          // Fall back to filesystem check.
        }
      }
      const fsParent = findFsParentConversationId(
        brainDirectory,
        id,
        hintParentId,
      );
      return {
        parentId: fsParent,
        isSubagent: Boolean(fsParent),
        source: fsParent ? "fs" : "none",
      };
    };

    const first = lookupParent(normalized, normalizedCandidateParent);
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
      depth: Math.max(1, steps),
      source: first.source,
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
