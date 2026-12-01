import type { RuntimeStatusTriageSnapshot } from "@runweave/shared/runtime-status-triage";
import { HttpError } from "./http";

function resolveUrl(apiBase: string, suffix: string): string {
  return `${apiBase.replace(/\/+$/u, "")}/api/runtime-status/triage${suffix}`;
}

async function parseError(response: Response): Promise<HttpError> {
  let message = "运行异常自动排查请求失败";
  try {
    const body = (await response.json()) as { message?: string };
    if (body?.message) message = body.message;
  } catch {
    // Keep fallback error message.
  }
  return new HttpError(response.status, message);
}

export async function fetchRuntimeStatusTriage(
  apiBase: string,
  token: string,
  signal?: AbortSignal,
): Promise<{ supported: boolean; snapshot: RuntimeStatusTriageSnapshot | null }> {
  const response = await fetch(resolveUrl(apiBase, ""), {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (response.status === 404) {
    return { supported: false, snapshot: null };
  }
  if (!response.ok) {
    throw await parseError(response);
  }
  return {
    supported: true,
    snapshot: (await response.json()) as RuntimeStatusTriageSnapshot,
  };
}

export async function snoozeRuntimeStatusIncident(
  apiBase: string,
  token: string,
  incidentId: string,
  mode: "1h" | "until-recovered",
  expectedRevision: number,
): Promise<RuntimeStatusTriageSnapshot> {
  const response = await fetch(
    resolveUrl(apiBase, `/incidents/${encodeURIComponent(incidentId)}/snooze`),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedRevision, mode }),
    },
  );
  if (!response.ok) throw await parseError(response);
  return (await response.json()) as RuntimeStatusTriageSnapshot;
}

export async function unsnoozeRuntimeStatusIncident(
  apiBase: string,
  token: string,
  incidentId: string,
  expectedRevision: number,
): Promise<RuntimeStatusTriageSnapshot> {
  const response = await fetch(
    resolveUrl(apiBase, `/incidents/${encodeURIComponent(incidentId)}/unsnooze`),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedRevision }),
    },
  );
  if (!response.ok) throw await parseError(response);
  return (await response.json()) as RuntimeStatusTriageSnapshot;
}

export async function triggerRuntimeStatusIncident(
  apiBase: string,
  token: string,
  incidentId: string,
  expectedRevision: number,
  idempotencyKey: string,
): Promise<RuntimeStatusTriageSnapshot> {
  const response = await fetch(
    resolveUrl(apiBase, `/incidents/${encodeURIComponent(incidentId)}/trigger`),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ expectedRevision }),
    },
  );
  if (!response.ok) throw await parseError(response);
  return (await response.json()) as RuntimeStatusTriageSnapshot;
}

export async function dismissRuntimeStatusIncident(
  apiBase: string,
  token: string,
  incidentId: string,
  expectedRevision: number,
): Promise<RuntimeStatusTriageSnapshot> {
  const response = await fetch(
    resolveUrl(apiBase, `/incidents/${encodeURIComponent(incidentId)}/dismiss`),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expectedRevision }),
    },
  );
  if (!response.ok) throw await parseError(response);
  return (await response.json()) as RuntimeStatusTriageSnapshot;
}
