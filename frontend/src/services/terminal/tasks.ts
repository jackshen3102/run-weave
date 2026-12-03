import type {
  CreateTerminalTaskRequest,
  DeliverTaskDispatchNowRequest,
  DeliverTaskDispatchNowResponse,
  ListTerminalTasksQuery,
  TaskDispatchReceiptDetail,
  TerminalTask,
} from "@runweave/shared/terminal/task";
import { requestJson } from "../http";

interface ListTerminalTasksResponse {
  tasks: TerminalTask[];
}

export async function listTerminalTasks(
  apiBase: string,
  token: string,
  query?: ListTerminalTasksQuery,
  signal?: AbortSignal,
): Promise<TerminalTask[]> {
  const search = new URLSearchParams();
  if (query?.sourceTerminalSessionId) {
    search.set("sourceTerminalSessionId", query.sourceTerminalSessionId);
  }
  if (query?.deliverToSource !== undefined) {
    search.set("deliverToSource", String(query.deliverToSource));
  }
  const suffix = search.toString() ? `?${search.toString()}` : "";
  const response = await requestJson<ListTerminalTasksResponse>(
    apiBase,
    `/api/terminal/tasks${suffix}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    },
  );
  return Array.isArray(response.tasks) ? response.tasks : [];
}

export async function createTerminalTask(
  apiBase: string,
  token: string,
  payload: CreateTerminalTaskRequest,
): Promise<TerminalTask> {
  return requestJson<TerminalTask>(apiBase, "/api/terminal/tasks", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
}

export async function getTaskDispatchReceipt(
  apiBase: string,
  token: string,
  taskId: string,
  dispatchId: string,
  signal?: AbortSignal,
): Promise<TaskDispatchReceiptDetail> {
  return requestJson<TaskDispatchReceiptDetail>(
    apiBase,
    `/api/terminal/tasks/${encodeURIComponent(taskId)}/dispatches/${encodeURIComponent(dispatchId)}/receipt`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    },
  );
}

export async function deliverTaskDispatchNow(
  apiBase: string,
  token: string,
  taskId: string,
  dispatchId: string,
  payload: DeliverTaskDispatchNowRequest = {},
): Promise<DeliverTaskDispatchNowResponse> {
  return requestJson<DeliverTaskDispatchNowResponse>(
    apiBase,
    `/api/terminal/tasks/${encodeURIComponent(taskId)}/dispatches/${encodeURIComponent(dispatchId)}/deliver-now`,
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
