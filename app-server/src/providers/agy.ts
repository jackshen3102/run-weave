import { emptyAgyQuota } from "@runweave/shared/app-server/agy-quota";
import { ConversationReadError } from "../agents/conversation-source.js";
import type { AgyConversationReader } from "../agy/conversation-reader.js";
import type { AgyQuotaService } from "../agy/quota.js";
import type { AppServerProviderAdapter } from "./types.js";

export function createAgyAppServerProvider(deps: {
  conversationReader?: AgyConversationReader;
  quotaService?: AgyQuotaService;
}): AppServerProviderAdapter {
  return {
    id: "agy",
    supportsReconcile: false,
    readConversation: async (thread, signal, options) => {
      if (!deps.conversationReader) {
        throw new ConversationReadError(
          503,
          "AGY_READER_UNAVAILABLE",
          "AGY 会话读取服务尚未初始化",
        );
      }
      return deps.conversationReader.read(
        thread,
        signal,
        options?.includeActions || options?.metricsOnly
          ? {
              ...(options.includeActions ? { includeActions: true } : {}),
              ...(options.metricsOnly ? { metricsOnly: true } : {}),
            }
          : undefined,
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
      ? (threadId, signature, cwd) =>
          deps.conversationReader!.isSourceUnchanged(threadId, signature, cwd)
      : undefined,
    readQuota: (refresh) =>
      deps.quotaService
        ? deps.quotaService.read(refresh)
        : Promise.resolve(emptyAgyQuota("unsupported")),
  };
}
