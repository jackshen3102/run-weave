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
 * Codex rollout session_meta). Production code defaults to real system reads;
 * Layer 2 offline corpus replay injects the exact facts captured in trace.env.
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
}
