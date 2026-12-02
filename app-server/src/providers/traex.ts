import type { TraeConversationReader } from "../trae/conversation-reader.js";
import type { TraeThreadLifecycleReader } from "../trae/lifecycle-reader.js";
import type { AppServerProviderAdapter } from "./types.js";

export function createTraexAppServerProvider(deps: {
  conversationReader?: TraeConversationReader;
  lifecycleReader?: TraeThreadLifecycleReader;
}): AppServerProviderAdapter {
  return {
    id: "traex",
    supportsReconcile: true,
    readConversation: deps.conversationReader
      ? (thread, signal) =>
          deps.conversationReader!.read(thread.threadId, signal)
      : undefined,
    readThreadSummary: deps.lifecycleReader
      ? (thread) =>
          deps.lifecycleReader!.readThread(thread.threadId, thread.agent)
      : undefined,
    readThreadDetail: deps.lifecycleReader
      ? async (thread) => {
          const detail = await deps.lifecycleReader!.readThread(
            thread.threadId,
            thread.agent,
          );
          return {
            thread,
            availability: detail ? "available" : "thread_not_found",
            ...(detail ? { detail } : {}),
          };
        }
      : undefined,
  };
}
