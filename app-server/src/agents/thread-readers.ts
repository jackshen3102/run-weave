import type {
  AppServerThreadDetail,
  AppServerThreadDetailResponse,
  AppServerThreadRef,
} from "@runweave/shared/app-server-events";
import type { AgyConversationReader } from "../agy/conversation-reader.js";
import type { ClaudeConversationReader } from "../claude/conversation-reader.js";
import type { CodexThreadDetailReader } from "../codex/client.js";
import type { PiSessionReader } from "../pi/session-reader.js";
import { createAgyAppServerProvider } from "../providers/agy.js";
import { createClaudeAppServerProvider } from "../providers/claude.js";
import { createCodexAppServerProvider } from "../providers/codex.js";
import { createPiAppServerProvider } from "../providers/pi.js";
import { AppServerProviderRegistry } from "../providers/registry.js";
import { createTraexAppServerProvider } from "../providers/traex.js";
import type { TraeThreadLifecycleReader } from "../trae/lifecycle-reader.js";

export interface ThreadReader {
  supports: (thread: AppServerThreadRef) => boolean;
  summary: (
    thread: AppServerThreadRef,
  ) => Promise<AppServerThreadDetail | null>;
  detail: (
    thread: AppServerThreadRef,
  ) => Promise<AppServerThreadDetailResponse>;
}

/** Provider-registry backed thread detail/summary reader shared by HTTP history endpoints. */
export function createThreadReaders(options: {
  piSessionReader: PiSessionReader;
  traeLifecycleReader: TraeThreadLifecycleReader;
  codexThreadDetailReader: CodexThreadDetailReader;
  claudeConversationReader?: ClaudeConversationReader;
  agyConversationReader?: AgyConversationReader;
  registry?: AppServerProviderRegistry;
}) {
  const registry =
    options.registry ??
    new AppServerProviderRegistry([
      createCodexAppServerProvider({
        threadDetailReader: options.codexThreadDetailReader,
      }),
      createAgyAppServerProvider({
        conversationReader: options.agyConversationReader,
      }),
      createTraexAppServerProvider({
        lifecycleReader: options.traeLifecycleReader,
      }),
      createClaudeAppServerProvider({
        conversationReader: options.claudeConversationReader,
      }),
      createPiAppServerProvider({
        sessionReader: options.piSessionReader,
      }),
    ]);

  const fallback: ThreadReader = {
    supports: () => true,
    summary: async () => null,
    detail: (thread) =>
      options.codexThreadDetailReader.readThreadDetail(thread),
  };

  return (thread: AppServerThreadRef): ThreadReader => {
    const adapter = registry.resolve(thread.agent);
    if (!adapter) return fallback;
    return {
      supports: () => true,
      summary: (target) =>
        adapter.readThreadSummary
          ? adapter.readThreadSummary(target)
          : Promise.resolve(null),
      detail: (target) =>
        adapter.readThreadDetail
          ? adapter.readThreadDetail(target)
          : fallback.detail(target),
    };
  };
}
