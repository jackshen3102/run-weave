import { beginDiagnosticAction } from "../../lib/action-diagnostics";
import { HttpError } from "../http";
import type {
  PrepareTerminalAgentRequest,
  PrepareTerminalAgentResponse,
  RecoverTerminalAgentRequest,
  RecoverTerminalAgentResponse,
} from "@runweave/shared/terminal/agent-preparation";
import type { TerminalStateResponse } from "@runweave/shared/terminal/events";
import type {
  CreateTerminalClipboardFileRequest,
  CreateTerminalClipboardFileResponse,
  CreateTerminalClipboardImageRequest,
  CreateTerminalClipboardImageResponse,
  SendTerminalInputRequest,
  SendTerminalInputResponse,
} from "@runweave/shared/terminal/input";
import type {
  CreateTerminalSessionRequest,
  CreateTerminalSessionResponse,
  CreateTerminalEventsWsTicketResponse,
  CreateTerminalWsTicketResponse,
  TerminalSessionHistoryResponse,
  TerminalSessionListItem,
  TerminalSessionStatusResponse,
  UpdateTerminalSessionRequest,
} from "@runweave/shared/terminal/session";
import { requestJson, requestVoid } from "../http";
import type { ForkTerminalAgentRequest, ForkTerminalAgentResponse, TerminalAgentForkTarget } from "@runweave/shared/terminal/agent-fork";
import type { TerminalCompletionViewedRequest } from "@runweave/shared/terminal/completion";

export async function getTerminalAgentForkTarget(apiBase: string, token: string, id: string): Promise<TerminalAgentForkTarget> {
  return requestJson(apiBase, `/api/terminal/session/${encodeURIComponent(id)}/agent/fork-target`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  });
}

export async function forkTerminalAgent(apiBase: string, token: string, id: string, payload: ForkTerminalAgentRequest): Promise<ForkTerminalAgentResponse> {
  return requestJson(apiBase, `/api/terminal/session/${encodeURIComponent(id)}/agent/fork`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(75_000),
  });
}

export async function reportTerminalCompletionViewed(
  apiBase: string, token: string, terminalSessionId: string, payload: TerminalCompletionViewedRequest,
): Promise<void> {
  return requestVoid(apiBase, `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/completion-viewed`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
}

export async function createTerminalSession(
  apiBase: string,
  token: string,
  payload: CreateTerminalSessionRequest,
): Promise<CreateTerminalSessionResponse> {
  void window.electronAPI?.checkAppServer?.().catch(() => {
    // Health prompts are advisory; terminal creation must continue.
  });
  return requestJson<CreateTerminalSessionResponse>(
    apiBase,
    "/api/terminal/session",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function listTerminalSessions(
  apiBase: string,
  token: string,
  signal?: AbortSignal,
): Promise<TerminalSessionListItem[]> {
  return requestJson<TerminalSessionListItem[]>(
    apiBase,
    "/api/terminal/session",
    {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    },
  );
}

export async function updateTerminalSession(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  payload: UpdateTerminalSessionRequest,
  signal?: AbortSignal,
): Promise<TerminalSessionListItem> {
  return requestJson<TerminalSessionListItem>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal,
    },
  );
}

export async function getTerminalSession(
  apiBase: string,
  token: string,
  terminalSessionId: string,
): Promise<TerminalSessionStatusResponse> {
  return requestJson<TerminalSessionStatusResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
}

export async function getTerminalState(
  apiBase: string,
  token: string,
  terminalSessionId: string,
): Promise<TerminalStateResponse> {
  return requestJson<TerminalStateResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/state`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
}

export async function sendTerminalInput(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  payload: SendTerminalInputRequest,
  signal?: AbortSignal,
  diagnostics?: ReturnType<typeof beginDiagnosticAction> | null,
): Promise<SendTerminalInputResponse> {
  // Exiting tmux copy mode is a viewport control command, not a user terminal_send action.
  const activeDiagnostics =
    diagnostics !== undefined
      ? diagnostics
      : payload.mode === "tmux_exit_copy_mode"
        ? null
        : beginDiagnosticAction("terminal_send", payload.operationId, { apiBase, terminalSessionId });
  const operationId = payload.operationId ?? activeDiagnostics?.id ?? crypto.randomUUID();
  activeDiagnostics?.stage("request_started");
  try {
    const result = await requestJson<SendTerminalInputResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/input`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ ...payload, operationId }),
      signal,
    },
    );
    const confirmed = result.operationId === operationId &&
      result.terminalSessionId === terminalSessionId && result.inputAccepted && result.inputEnqueued;
    activeDiagnostics?.stage(confirmed ? "confirmed" : "unknown");
    return result;
  } catch (error) {
    activeDiagnostics?.stage(error instanceof HttpError && error.status >= 400 && error.status < 500 && error.status !== 408 ? "failed" : "unknown", error);
    throw error;
  }
}

export async function getTerminalHistory(
  apiBase: string,
  token: string,
  terminalSessionId: string,
): Promise<TerminalSessionHistoryResponse> {
  return requestJson<TerminalSessionHistoryResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/history`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
}

export async function deleteTerminalSession(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  options?: { keepalive?: boolean },
): Promise<void> {
  return requestVoid(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      keepalive: options?.keepalive,
    },
  );
}

export async function closeTerminalSessionWithChildren(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  payload: import("@runweave/shared/terminal/task").CloseTerminalSessionRequest,
): Promise<import("@runweave/shared/terminal/task").CloseTerminalSessionResponse> {
  const path = `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/close`;
  const response = await fetch(`${apiBase}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    let body: Record<string, unknown> | undefined;
    try {
      const parsed = (await response.json()) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed JSON error bodies.
    }
    const message =
      typeof body?.message === "string" && body.message.trim()
        ? body.message
        : `POST ${path} failed: ${response.status}`;
    const code = typeof body?.code === "string" ? body.code : undefined;
    throw new HttpError(response.status, message, body, code);
  }
  return (await response.json()) as import("@runweave/shared/terminal/task").CloseTerminalSessionResponse;
}

export async function reorderTerminalSessions(
  apiBase: string,
  token: string,
  projectId: string,
  orderedIds: string[],
): Promise<void> {
  return requestVoid(apiBase, "/api/terminal/session/reorder", {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ projectId, orderedIds }),
  });
}

export async function prepareTerminalAgent(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  payload: PrepareTerminalAgentRequest,
): Promise<PrepareTerminalAgentResponse> {
  return requestJson<PrepareTerminalAgentResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/agent/prepare`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function recoverTerminalAgent(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  payload: RecoverTerminalAgentRequest,
): Promise<RecoverTerminalAgentResponse> {
  return requestJson<RecoverTerminalAgentResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/agent/recover`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function createTerminalWsTicket(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  signal: AbortSignal,
): Promise<CreateTerminalWsTicketResponse> {
  return requestJson<CreateTerminalWsTicketResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/ws-ticket`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      priority: "high",
      signal,
      retryWhenOnline: true,
    },
  );
}

export async function createTerminalEventsWsTicket(
  apiBase: string,
  token: string,
): Promise<CreateTerminalEventsWsTicketResponse> {
  return requestJson<CreateTerminalEventsWsTicketResponse>(
    apiBase,
    "/api/terminal/events/ws-ticket",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      priority: "high",
    },
  );
}

export async function createTerminalSessionClipboardImage(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  payload: CreateTerminalClipboardImageRequest,
  signal?: AbortSignal,
): Promise<CreateTerminalClipboardImageResponse> {
  return requestJson<CreateTerminalClipboardImageResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/clipboard-image`,
    {
      signal,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function createTerminalSessionClipboardFile(
  apiBase: string,
  token: string,
  terminalSessionId: string,
  payload: CreateTerminalClipboardFileRequest,
  signal?: AbortSignal,
): Promise<CreateTerminalClipboardFileResponse> {
  return requestJson<CreateTerminalClipboardFileResponse>(
    apiBase,
    `/api/terminal/session/${encodeURIComponent(terminalSessionId)}/clipboard-file`,
    {
      signal,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    },
  );
}

export async function terminalTextAttachmentRequest<T>(
  apiBase: string, token: string, sessionId: string, suffix: string,
  method = "GET", payload?: unknown,
): Promise<T> {
  return requestJson<T>(apiBase, `/api/terminal/session/${encodeURIComponent(sessionId)}/text-attachments${suffix}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }), signal: AbortSignal.timeout(20_000),
  });
}

export async function terminalTextAttachmentAction(
  apiBase: string, token: string, sessionId: string, id: string, action: "release" | "retain",
): Promise<void> {
  return requestVoid(apiBase, `/api/terminal/session/${encodeURIComponent(sessionId)}/text-attachments/${encodeURIComponent(id)}${action === "retain" ? "/retain" : ""}`, {
    method: action === "retain" ? "POST" : "DELETE", headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
  });
}

export async function readTerminalTextAttachment(
  apiBase: string, token: string, sessionId: string, attachment: import("@runweave/shared/terminal/text-attachments").TerminalTextAttachment,
): Promise<string> {
  const { requestText } = await import("../http");
  const text = await requestText(apiBase, `/api/terminal/session/${encodeURIComponent(sessionId)}/text-attachments/${encodeURIComponent(attachment.id)}/content`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
  });
  const bytes = new TextEncoder().encode(text);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (text.length !== attachment.utf16Length || bytes.length !== attachment.utf8Bytes || hash !== attachment.sha256) throw new Error("附件内容校验失败");
  return text;
}

export function getHandoffPreview(apiBase: string, token: string, id: string, signal?: AbortSignal) {
  return requestJson<import("@runweave/shared/terminal/context-handoff").TerminalContextHandoffPreview>(
    apiBase, `/api/terminal/session/${encodeURIComponent(id)}/agent/handoff-preview`,
    { headers: { Authorization: `Bearer ${token}` }, signal });
}

export function createContextHandoff(apiBase: string, token: string, id: string,
  request: import("@runweave/shared/terminal/context-handoff").CreateTerminalContextHandoffRequest) {
  return requestJson<import("@runweave/shared/terminal/context-handoff").CreateTerminalContextHandoffResponse>(
    apiBase, `/api/terminal/session/${encodeURIComponent(id)}/agent/handoff`, { method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(request) });
}
