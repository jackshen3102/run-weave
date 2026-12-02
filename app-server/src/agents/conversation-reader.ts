import { createHash } from "node:crypto";
import type { AppServerThreadRef } from "@runweave/shared/app-server-events";
import type {
  AppServerConversationResponse,
  ConversationTurn,
} from "@runweave/shared/terminal/conversation";
import {
  budgetHandoff,
  HandoffBudgetError,
} from "@runweave/shared/terminal/handoff-budgeter";
import type { AgyConversationReader } from "../agy/conversation-reader.js";
import type { ClaudeConversationReader } from "../claude/conversation-reader.js";
import type { CodexConversationReader } from "../codex/conversation-reader.js";
import type { PiSessionReader } from "../pi/session-reader.js";
import { createAgyAppServerProvider } from "../providers/agy.js";
import { createClaudeAppServerProvider } from "../providers/claude.js";
import { createCodexAppServerProvider } from "../providers/codex.js";
import { createPiAppServerProvider } from "../providers/pi.js";
import { AppServerProviderRegistry } from "../providers/registry.js";
import { createTraexAppServerProvider } from "../providers/traex.js";
import type { TraeConversationReader } from "../trae/conversation-reader.js";
import type { AnalysisEvidenceReader } from "./analysis-evidence-reader.js";
import { ConversationReadError } from "./conversation-source.js";
import type { SupervisionConversationReader } from "./supervision-reader.js";

export class ConversationReader {
  private readonly registry: AppServerProviderRegistry;

  constructor(
    codex: CodexConversationReader,
    pi: PiSessionReader,
    trae: TraeConversationReader,
    private readonly supervision?: SupervisionConversationReader,
    private readonly analysis?: AnalysisEvidenceReader,
    claude?: ClaudeConversationReader,
    agy?: AgyConversationReader,
    registry?: AppServerProviderRegistry,
  ) {
    this.registry =
      registry ??
      new AppServerProviderRegistry([
        createCodexAppServerProvider({ conversationReader: codex }),
        createPiAppServerProvider({ sessionReader: pi }),
        createTraexAppServerProvider({ conversationReader: trae }),
        createClaudeAppServerProvider({ conversationReader: claude }),
        createAgyAppServerProvider({ conversationReader: agy }),
      ]);
  }

  async readAnalysis(thread: AppServerThreadRef, cursor?: string) {
    if (thread.agent !== "codex" || !this.analysis) {
      return {
        events: [],
        nextCursor: cursor ?? "",
        coverage: "unavailable" as const,
        bytes: 0,
      };
    }
    return this.analysis.read(thread.threadId, thread.projectId, cursor);
  }

  async readSupervision(
    thread: AppServerThreadRef | { agent: "codex"; threadId: string },
    requiredIds: string[],
  ) {
    if (thread.agent !== "codex")
      return { ...(await this.read(thread)), indexing: false };
    if (!this.supervision)
      throw new ConversationReadError(
        503,
        "SUPERVISION_READER_UNAVAILABLE",
        "监控读取服务尚未初始化",
      );
    return this.supervision.read(thread.threadId, requiredIds);
  }

  async read(
    thread: Pick<AppServerThreadRef, "agent" | "threadId" | "pi"> &
      Partial<Pick<AppServerThreadRef, "cwd">>,
    signal?: AbortSignal,
    handoffCwd?: string,
    options?: { includeActions?: boolean; metricsOnly?: boolean },
  ): Promise<AppServerConversationResponse> {
    const adapter = this.registry.resolve(thread.agent);
    const supported = Boolean(adapter?.readConversation);
    const content = adapter?.readConversation
      ? await adapter.readConversation(thread, signal, options)
      : null;
    const response: AppServerConversationResponse = {
      threadId: thread.threadId,
      provider: thread.agent,
      availability: !supported
        ? "provider_unsupported"
        : content
          ? "available"
          : "source_missing",
      readAt: new Date().toISOString(),
      partial: content?.partial ?? false,
      turns: content?.turns ?? [],
      ...(content && "sessionMetrics" in content && content.sessionMetrics
        ? { sessionMetrics: content.sessionMetrics }
        : {}),
    };
    if (options?.metricsOnly) return { ...response, turns: [] };
    if (handoffCwd !== undefined) {
      if (response.partial || response.availability !== "available")
        return { ...response, turns: [] };
      try {
        const revision = createHash("sha256")
          .update(JSON.stringify(response.turns))
          .digest("hex");
        return {
          ...response,
          turns: [],
          handoff: {
            revision,
            ...budgetHandoff(
              response.turns,
              response.provider,
              response.threadId,
              handoffCwd,
            ),
          },
        };
      } catch (error) {
        if (error instanceof HandoffBudgetError)
          throw new ConversationReadError(
            error.status,
            "HANDOFF_PROJECTION_UNAVAILABLE",
            error.message,
          );
        throw error;
      }
    }
    return recentConversation(response);
  }
}

/** Keep recent messages within the transport budget, including JSON escaping and metadata. */
function recentConversation(
  response: AppServerConversationResponse,
): AppServerConversationResponse {
  const limit = 8 * 1024 * 1024 - 2048;
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let remaining = limit - size({ ...response, partial: true, turns: [] });
  const sizes = response.turns.map((turn) => size(turn) + 1);
  if (sizes.reduce((sum, bytes) => sum + bytes, 0) <= remaining) return response;
  const turns: ConversationTurn[] = [];
  for (let index = response.turns.length - 1; index >= 0; index--) {
    const turn = response.turns[index]!;
    if (sizes[index]! <= remaining) {
      turns.push(turn);
      remaining -= sizes[index]!;
      continue;
    }
    remaining -= size({ ...turn, messages: [] }) + 1;
    const messages: ConversationTurn["messages"] = [];
    for (let m = turn.messages.length - 1; m >= 0; m--) {
      const message = turn.messages[m]!;
      const bytes = size(message) + 1;
      if (bytes <= remaining) {
        messages.push(message);
        remaining -= bytes;
        continue;
      }
      let low = 0;
      let high = message.text.length;
      while (low < high) {
        const length = Math.ceil((low + high) / 2);
        if (size({ ...message, text: message.text.slice(-length) }) + 1 <= remaining)
          low = length;
        else high = length - 1;
      }
      if (low) {
        let text = message.text.slice(-low);
        if (/^[\uDC00-\uDFFF]/u.test(text)) text = text.slice(1);
        if (text) messages.push({ ...message, text });
      }
      break;
    }
    if (messages.length) turns.push({ ...turn, messages: messages.reverse() });
    break;
  }
  return { ...response, partial: true, turns: turns.reverse() };
}
