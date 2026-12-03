import type { CodexConversationContext } from "@runweave/shared/terminal/codex-context";
import type { TerminalPanelRecord, TerminalSessionRecord } from "../manager/records";

export interface AgyHierarchyObservation {
  isSubagent: boolean;
  parentConversationId: string | null;
  rootConversationId: string;
  depth: number;
  source: "db" | "fs" | "reverse_panel" | "none";
}

export interface CodexRolloutMetaObservation {
  isSubagent: boolean;
  parentThreadId?: string | null;
}

/**
 * Read-only port for environment observations (clock, AGY hierarchy DB/FS,
 * Codex rollout and conversation identity). Production defaults to real reads;
 * Offline replay supplies observations from the corpus environment.
 */
export interface TerminalStateObservationPort {
  nowMs?: () => number;
  resolveAgyHierarchy?: (
    conversationId: string,
    candidateParentId?: string,
  ) => AgyHierarchyObservation;
  readCodexRolloutMeta?: (
    threadId: string,
  ) => CodexRolloutMetaObservation | null;
  readCodexContext?: (panel: Pick<TerminalPanelRecord, "id" | "terminalSessionId">) => {
    managed: boolean;
    context: CodexConversationContext | null;
  };
  readCodexThreadIdentity?: (
    threadId: string,
    panel?: Pick<TerminalPanelRecord, "tmuxPaneId"> | null,
    session?: Pick<TerminalSessionRecord, "tmuxSocketPath"> | null,
  ) => Promise<boolean | null>;
}
