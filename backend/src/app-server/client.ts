import { WebSocket } from "ws";
import type { AppServerConversationQuery, AppServerConversationResponse, SupervisionConversationResponse } from "@runweave/shared/terminal/conversation";
import type { AppServerEventEnvelope, AppServerEventListResponse, AppServerEventStreamMessage, AppServerSyncStatusResponse, AppServerThreadDetailResponse, AppServerThreadListResponse, AppServerThreadResponse, CreateAppServerEventRequest } from "@runweave/shared/app-server-events";
import type { AppServerConnectionInfo } from "@runweave/shared/app-server/types";
import type { RuntimeStatusReport } from "@runweave/shared/runtime-status";
import type { AppServerThreadPreviewsResponse } from "@runweave/shared/app-server-events";

export class AppServerClient {
  constructor(private readonly connection: AppServerConnectionInfo) {}

  async getAnalysisEvidence(threadID: string, cursor?: string, signal?: AbortSignal): Promise<import("@runweave/shared/screen-recording").ScreenAgentEventPage> {
    const url = new URL(`${this.connection.baseUrl}/threads/${encodeURIComponent(threadID)}/analysis-evidence`);
    if (cursor) url.searchParams.set("cursor",cursor);
    const response = await fetch(url,{ headers: this.headers(),signal,cache: "no-store" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { code?: string; message?: string };
      throw new AppServerConversationError(response.status, body.message, body.code);
    }
    return await response.json() as import("@runweave/shared/screen-recording").ScreenAgentEventPage;
  }
  async getConversation(threadId: string, signal?: AbortSignal, query: AppServerConversationQuery = {}): Promise<AppServerConversationResponse> {
    const url = new URL(`${this.connection.baseUrl}/threads/${encodeURIComponent(threadId)}/conversation`);
    if (query.provider) url.searchParams.set("provider", query.provider);
    if (query.handoffCwd) url.searchParams.set("handoffCwd", query.handoffCwd);
    if (query.metricsOnly) url.searchParams.set("metricsOnly", "1");
    if (query.includeActions) url.searchParams.set("includeActions", "1");
    const response = await fetch(url, {
      headers: this.headers(), signal, cache: "no-store",
    });
    if ((query.handoffCwd || query.includeActions) && response.status === 400)
      return this.getConversation(threadId, signal, { provider: query.provider });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { code?: string; message?: string };
      throw new AppServerConversationError(response.status, body.message, body.code);
    }
    return await response.json() as AppServerConversationResponse;
  }

  async getSupervisionContext(threadId: string, requiredIds: string[], signal?: AbortSignal): Promise<SupervisionConversationResponse> {
    const url = new URL(`${this.connection.baseUrl}/threads/${encodeURIComponent(threadId)}/supervision-context`);
    for (const id of requiredIds) url.searchParams.append("messageId", id);
    const response = await fetch(url, { headers: this.headers(), signal, cache: "no-store" });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { code?: string; message?: string };
      throw new AppServerConversationError(response.status, body.message, body.code);
    }
    const body = await response.json() as SupervisionConversationResponse;
    if (body.indexing) throw new AppServerConversationError(503, `正在读取当前会话：${body.scannedBytes ?? 0}/${body.sourceBytes ?? 0} 字节`, "CONTEXT_INDEXING");
    return body;
  }

  async getThreadPreviews(threadIds: string[], signal?: AbortSignal): Promise<AppServerThreadPreviewsResponse | null> {
    const url = new URL(`${this.connection.baseUrl}/threads/previews`);
    for (const id of threadIds) url.searchParams.append("threadId", id);
    const response = await fetch(url, { headers: this.headers(), signal });
    return response.ok ? await response.json() as AppServerThreadPreviewsResponse : null;
  }

  async postEvent(
    event: CreateAppServerEventRequest,
    signal?: AbortSignal,
  ): Promise<AppServerEventEnvelope | null> {
    const response = await fetch(`${this.connection.baseUrl}/events`, {
      method: "POST",
      signal,
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(event),
    });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as { event?: AppServerEventEnvelope };
    return body.event ?? null;
  }

  async listEvents(options: {
    after: string | null;
    kinds: string[];
    limit?: number;
  }): Promise<AppServerEventListResponse | null> {
    const url = new URL(`${this.connection.baseUrl}/events`);
    if (options.after) {
      url.searchParams.set("after", options.after);
    }
    for (const kind of options.kinds) {
      url.searchParams.append("kind", kind);
    }
    if (options.limit) {
      url.searchParams.set("limit", String(options.limit));
    }
    const response = await fetch(url, { headers: this.headers() });
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as AppServerEventListResponse;
  }

  async listThreads(options: {
    projectId?: string;
    terminalSessionId?: string;
    terminalPanelId?: string;
    agent?: string;
    status?: string;
    after?: string | null;
    limit?: number;
  } = {}, signal?: AbortSignal): Promise<AppServerThreadListResponse | null> {
    const response = await fetch(
      this.buildStateUrl("/threads", options),
      { headers: this.headers(), signal },
    );
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as AppServerThreadListResponse;
  }

  async getThreadDetail(
    threadId: string,
    signal?: AbortSignal,
  ): Promise<AppServerThreadDetailResponse | "thread_not_found" | null> {
    const response = await fetch(
      `${this.connection.baseUrl}/threads/${encodeURIComponent(threadId)}/detail`,
      { headers: this.headers(), signal },
    );
    if (response.status === 404) {
      return "thread_not_found";
    }
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as AppServerThreadDetailResponse;
  }

  async getThread(threadId: string, signal?: AbortSignal): Promise<AppServerThreadResponse | null> {
    const response = await fetch(
      `${this.connection.baseUrl}/threads/${encodeURIComponent(threadId)}`,
      { headers: this.headers(), signal },
    );
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as AppServerThreadResponse;
  }

  async getSyncStatus(): Promise<AppServerSyncStatusResponse | null> {
    const response = await fetch(`${this.connection.baseUrl}/sync/status`, {
      headers: this.headers(),
    });
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as AppServerSyncStatusResponse;
  }

  async getRuntimeStatus(
    signal?: AbortSignal,
  ): Promise<RuntimeStatusReport | null> {
    const response = await fetch(`${this.connection.baseUrl}/runtime-status`, {
      headers: this.headers(),
      signal,
    });
    if (!response.ok) {
      return null;
    }
    return (await response.json()) as RuntimeStatusReport;
  }

  connectStream(options: {
    after: string | null;
    kinds: string[];
    onMessage: (message: AppServerEventStreamMessage) => void;
    onClose: () => void;
    onError: (error: Error) => void;
  }): WebSocket {
    const url = new URL(
      `${this.connection.baseUrl.replace(/^http/, "ws")}/events/stream`,
    );
    if (options.after) {
      url.searchParams.set("after", options.after);
    }
    for (const kind of options.kinds) {
      url.searchParams.append("kind", kind);
    }

    const socket = new WebSocket(url, {
      headers: this.headers(),
    });
    socket.on("message", (raw) => {
      try {
        options.onMessage(JSON.parse(String(raw)) as AppServerEventStreamMessage);
      } catch (error) {
        options.onError(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.on("close", options.onClose);
    socket.on("error", options.onError);
    return socket;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...extra,
      Authorization: `Bearer ${this.connection.token}`,
    };
  }

  private buildStateUrl(
    pathname: string,
    options: {
      projectId?: string;
      terminalSessionId?: string;
      terminalPanelId?: string;
      agent?: string;
      status?: string;
      after?: string | null;
      limit?: number;
    },
  ): string {
    const url = new URL(`${this.connection.baseUrl}${pathname}`);
    if (options.projectId) {
      url.searchParams.set("projectId", options.projectId);
    }
    if (options.terminalSessionId) {
      url.searchParams.set("terminalSessionId", options.terminalSessionId);
    }
    if (options.terminalPanelId) {
      url.searchParams.set("terminalPanelId", options.terminalPanelId);
    }
    if (options.agent) {
      url.searchParams.set("agent", options.agent);
    }
    if (options.status) {
      url.searchParams.set("status", options.status);
    }
    if (options.after) {
      url.searchParams.set("after", options.after);
    }
    if (options.limit) {
      url.searchParams.set("limit", String(options.limit));
    }
    return url.toString();
  }
}

export class AppServerConversationError extends Error {
  constructor(readonly status: number, message = "App Server conversation unavailable", readonly code?: string) { super(message); }
}
