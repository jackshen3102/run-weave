import { emptyCodexQuota } from "@runweave/shared/app-server/codex-quota";
import type { CodexThreadDetailReader } from "../codex/client.js";
import type { CodexConversationReader } from "../codex/conversation-reader.js";
import type { CodexQuotaService } from "../codex/quota.js";
import type { AppServerProviderAdapter } from "./types.js";

export function createCodexAppServerProvider(deps: {
  conversationReader?: CodexConversationReader;
  threadDetailReader?: CodexThreadDetailReader;
  quotaService?: CodexQuotaService;
}): AppServerProviderAdapter {
  return {
    id: "codex",
    supportsReconcile: true,
    readConversation: deps.conversationReader
      ? (thread, signal, options) =>
          deps.conversationReader!.read(thread.threadId, signal, options)
      : undefined,
    readThreadSummary: async () => null,
    readThreadDetail: deps.threadDetailReader
      ? (thread) => deps.threadDetailReader!.readThreadDetail(thread)
      : undefined,
    readQuota: (refresh) =>
      deps.quotaService
        ? deps.quotaService.read(refresh)
        : Promise.resolve(emptyCodexQuota("unsupported")),
  };
}
