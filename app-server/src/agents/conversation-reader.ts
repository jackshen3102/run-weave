import { createHash } from "node:crypto";
import { budgetHandoff, HandoffBudgetError } from "@runweave/shared/terminal/handoff-budgeter";
import type { AnalysisEvidenceReader } from "./analysis-evidence-reader.js";
import type { SupervisionConversationReader } from "./supervision-reader.js";
import type { AppServerThreadRef } from "@runweave/shared/app-server-events";
import type { AppServerConversationResponse, ConversationTurn } from "@runweave/shared/terminal/conversation";
import type { AgyConversationReader } from "../agy/conversation-reader.js";
import type { CodexConversationReader } from "../codex/conversation-reader.js";
import type { ClaudeConversationReader } from "../claude/conversation-reader.js";
import type { PiSessionReader } from "../pi/session-reader.js";
import type { TraeConversationReader } from "../trae/conversation-reader.js";
import { ConversationReadError } from "./conversation-source.js";

export class ConversationReader {
  constructor(private readonly codex: CodexConversationReader, private readonly pi: PiSessionReader, private readonly trae: TraeConversationReader, private readonly supervision?: SupervisionConversationReader, private readonly analysis?: AnalysisEvidenceReader, private readonly claude?: ClaudeConversationReader, private readonly agy?: AgyConversationReader) {}

  async readAnalysis(thread: AppServerThreadRef, cursor?: string) {
    if (thread.agent !== "codex" || !this.analysis) return { events: [],nextCursor: cursor ?? "",coverage: "unavailable" as const,bytes: 0 };
    return this.analysis.read(thread.threadId,thread.projectId,cursor);
  }

  async readSupervision(thread: AppServerThreadRef | { agent: "codex"; threadId: string }, requiredIds: string[]) {
    if (thread.agent !== "codex") return { ...await this.read(thread), indexing: false };
    if (!this.supervision) throw new ConversationReadError(503, "SUPERVISION_READER_UNAVAILABLE", "监控读取服务尚未初始化");
    return this.supervision.read(thread.threadId, requiredIds);
  }

  // Claude, Codex and Trae verify controlled sources; Pi needs its registered file context.
  async read(
    thread: Pick<AppServerThreadRef, "agent" | "threadId" | "pi"> & Partial<Pick<AppServerThreadRef, "cwd">>,
    signal?: AbortSignal,
    handoffCwd?: string,
    options?: { includeActions?: boolean; metricsOnly?: boolean },
  ): Promise<AppServerConversationResponse> {
    const isTrae = ["trae", "traecli", "traex"].includes(thread.agent);
    const supported = thread.agent === "codex" || thread.agent === "pi" || thread.agent === "claude" || thread.agent === "agy" || isTrae;
    if (thread.agent === "claude" && !this.claude) throw new ConversationReadError(503, "CLAUDE_READER_UNAVAILABLE", "Claude 会话读取服务尚未初始化");
    if (thread.agent === "agy" && !this.agy) throw new ConversationReadError(503, "AGY_READER_UNAVAILABLE", "AGY 会话读取服务尚未初始化");
    const readerOptions = options?.includeActions ? { includeActions: true } : undefined;
    const content = thread.agent === "codex" ? await this.codex.read(thread.threadId, signal, options)
      : thread.agent === "pi" ? await this.pi.readConversation(thread, signal)
      : thread.agent === "claude" ? await this.claude!.read(thread, signal, readerOptions)
      : thread.agent === "agy" ? await this.agy!.read(thread, signal, readerOptions)
      : isTrae ? await this.trae.read(thread.threadId, signal) : null;
    const response: AppServerConversationResponse = {
      threadId: thread.threadId, provider: thread.agent,
      availability: !supported ? "provider_unsupported" : content ? "available" : "source_missing",
      readAt: new Date().toISOString(), partial: content?.partial ?? false, turns: content?.turns ?? [],
      ...(content && "sessionMetrics" in content && content.sessionMetrics
        ? { sessionMetrics: content.sessionMetrics }
        : {}),
    };
    if (options?.metricsOnly) return { ...response, turns: [] };
    if (handoffCwd !== undefined) {
      if (response.partial || response.availability !== "available") return { ...response, turns: [] };
      try {
        const revision = createHash("sha256").update(JSON.stringify(response.turns)).digest("hex");
        return { ...response, turns: [], handoff: { revision,
          ...budgetHandoff(response.turns, response.provider, response.threadId, handoffCwd) } };
      } catch (error) {
        if (error instanceof HandoffBudgetError) throw new ConversationReadError(error.status, "HANDOFF_PROJECTION_UNAVAILABLE", error.message);
        throw error;
      }
    }
    return recentConversation(response);
  }
}

/** Keep recent messages within the transport budget, including JSON escaping and metadata. */
function recentConversation(response: AppServerConversationResponse): AppServerConversationResponse {
  // Leave room for the Backend's terminal/panel target envelope.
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
      // A single oversized answer must not hide all of the latest conversation.
      let low = 0;
      let high = message.text.length;
      while (low < high) {
        const length = Math.ceil((low + high) / 2);
        if (size({ ...message, text: message.text.slice(-length) }) + 1 <= remaining) low = length;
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
