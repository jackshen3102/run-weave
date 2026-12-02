import { ConversationReadError } from "../agents/conversation-source.js";
import type { ClaudeConversationReader } from "../claude/conversation-reader.js";
import type { AppServerProviderAdapter } from "./types.js";

export function createClaudeAppServerProvider(deps: {
  conversationReader?: ClaudeConversationReader;
}): AppServerProviderAdapter {
  return {
    id: "claude",
    supportsReconcile: false,
    readConversation: async (thread, signal, options) => {
      if (!deps.conversationReader) {
        throw new ConversationReadError(
          503,
          "CLAUDE_READER_UNAVAILABLE",
          "Claude 会话读取服务尚未初始化",
        );
      }
      return deps.conversationReader.read(
        thread,
        signal,
        options?.includeActions ? { includeActions: true } : undefined,
      );
    },
    readThreadSummary: async (thread) =>
      (await deps.conversationReader?.summary(thread)) ?? null,
    readThreadDetail: async (thread) => {
      if (!deps.conversationReader) {
        return { thread, availability: "provider_unavailable" };
      }
      const detail = await deps.conversationReader.summary(thread);
      return {
        thread,
        availability: detail ? "available" : "thread_not_found",
        ...(detail ? { detail } : {}),
      };
    },
    isPreviewSourceUnchanged: deps.conversationReader
      ? (threadId, signature) =>
          deps.conversationReader!.isSourceUnchanged(threadId, signature)
      : undefined,
  };
}
