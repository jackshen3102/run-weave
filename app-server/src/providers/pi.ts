import type { PiSessionReader } from "../pi/session-reader.js";
import type { AppServerProviderAdapter } from "./types.js";

export function createPiAppServerProvider(deps: {
  sessionReader?: PiSessionReader;
}): AppServerProviderAdapter {
  return {
    id: "pi",
    supportsReconcile: true,
    readConversation: deps.sessionReader
      ? (thread, signal) => deps.sessionReader!.readConversation(thread, signal)
      : undefined,
    readThreadSummary: deps.sessionReader
      ? async (thread) => (await deps.sessionReader!.read(thread))?.summary ?? null
      : undefined,
    readThreadDetail: deps.sessionReader
      ? async (thread) => {
          const result = await deps.sessionReader!.read(thread);
          return {
            thread,
            availability: result ? "available" : "thread_not_found",
            ...(result ? { detail: result.detail } : {}),
          };
        }
      : undefined,
  };
}
