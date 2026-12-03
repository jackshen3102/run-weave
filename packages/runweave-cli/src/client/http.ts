import { HttpError } from "../errors.js";

interface ErrorPayload {
  code?: unknown;
  error?: unknown;
  message?: unknown;
  details?: unknown;
  errors?: unknown;
}

interface PanelCandidate {
  panelId?: unknown;
  alias?: unknown;
  role?: unknown;
}

export interface RequestOptions extends RequestInit {
  retryOnUnauthorized?: boolean;
}

export async function requestJson<T>(
  baseUrl: string,
  apiPath: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(`${baseUrl}${apiPath}`, init);
  if (!response.ok) {
    throw await buildHttpError(response, apiPath, init);
  }
  return (await response.json()) as T;
}

export async function requestVoid(
  baseUrl: string,
  apiPath: string,
  init?: RequestInit,
): Promise<void> {
  const response = await fetch(`${baseUrl}${apiPath}`, init);
  if (!response.ok) {
    throw await buildHttpError(response, apiPath, init);
  }
}

async function buildHttpError(
  response: Response,
  apiPath: string,
  init?: RequestInit,
): Promise<HttpError> {
  const fallback = `${init?.method ?? "GET"} ${apiPath} failed: ${response.status}`;
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";

  if (contentType.includes("application/json")) {
    try {
      const payload = (await response.json()) as ErrorPayload &
        Record<string, unknown>;
      const code =
        typeof payload.code === "string" && payload.code.trim()
          ? payload.code.trim()
          : undefined;
      const rawMessage = formatErrorPayloadMessage(payload);
      if (rawMessage) {
        const message = code
          ? `${code} (HTTP ${response.status}): ${rawMessage}`
          : `HTTP ${response.status}: ${rawMessage}`;
        return new HttpError(response.status, message, { code, payload });
      }
      if (code) {
        return new HttpError(
          response.status,
          `${code} (HTTP ${response.status}): ${fallback}`,
          {
            code,
            payload,
          },
        );
      }
    } catch {
      // Keep the fallback error when the server returns malformed JSON.
    }
  }

  return new HttpError(response.status, fallback);
}

function formatErrorPayloadMessage(
  payload: ErrorPayload & Record<string, unknown>,
): string | null {
  const message =
    typeof payload.message === "string" && payload.message.trim()
      ? payload.message
      : typeof payload.error === "string" && payload.error.trim()
        ? payload.error
        : null;
  if (!message) {
    return null;
  }
  const panelCandidates = formatPanelCandidates(payload.details);
  const fieldErrors =
    formatFieldErrors(payload.details) ?? formatFieldErrors(payload.errors);
  const extraPayload = formatExtraPayload(payload);
  if (!panelCandidates && !fieldErrors && !extraPayload) {
    return message;
  }
  return [message, panelCandidates, fieldErrors, extraPayload]
    .filter(Boolean)
    .join("\n");
}

function formatExtraPayload(payload: Record<string, unknown>): string | null {
  const ignoredKeys = new Set([
    "code",
    "error",
    "message",
    "details",
    "errors",
  ]);
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!ignoredKeys.has(key) && value !== undefined) {
      extra[key] = value;
    }
  }
  if (
    payload.details &&
    typeof payload.details === "object" &&
    !("panels" in payload.details) &&
    !("fieldErrors" in payload.details) &&
    !("formErrors" in payload.details)
  ) {
    extra.details = payload.details;
  }
  return Object.keys(extra).length > 0 ? JSON.stringify(extra) : null;
}

function formatFieldErrors(details: unknown): string | null {
  if (!details || typeof details !== "object") return null;
  const { fieldErrors, formErrors } = details as {
    fieldErrors?: unknown;
    formErrors?: unknown;
  };
  const lines: string[] = [];
  if (
    fieldErrors &&
    typeof fieldErrors === "object" &&
    !Array.isArray(fieldErrors)
  ) {
    for (const [field, errors] of Object.entries(fieldErrors)) {
      if (!Array.isArray(errors)) continue;
      for (const error of errors) {
        if (typeof error === "string") lines.push(`${field}: ${error}`);
      }
    }
  }
  if (Array.isArray(formErrors)) {
    for (const error of formErrors) {
      if (typeof error === "string") lines.push(error);
    }
  }
  return lines.length ? lines.join("\n") : null;
}

function formatPanelCandidates(details: unknown): string | null {
  if (!details || typeof details !== "object" || !("panels" in details)) {
    return null;
  }
  const panels = (details as { panels?: unknown }).panels;
  if (!Array.isArray(panels) || panels.length === 0) {
    return null;
  }
  return [
    "Candidate panels:",
    ...panels.map(
      (panel) => `- ${formatPanelCandidate(panel as PanelCandidate)}`,
    ),
  ].join("\n");
}

function formatPanelCandidate(panel: PanelCandidate): string {
  const fields = [
    formatCandidateField("panelId", panel.panelId),
    formatCandidateField("alias", panel.alias),
    formatCandidateField("role", panel.role),
  ].filter((field): field is string => Boolean(field));
  return fields.join(", ");
}

function formatCandidateField(name: string, value: unknown): string | null {
  return typeof value === "string" && value.trim() ? `${name}=${value}` : null;
}
