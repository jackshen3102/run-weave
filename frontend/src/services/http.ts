export class HttpError extends Error {
  readonly status: number;
  readonly details: unknown;
  readonly code?: string;

  constructor(status: number, message: string, details?: unknown, code?: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.details = details;
    this.code = code;
  }
}

function buildUrl(apiBase: string, path: string): string {
  return `${apiBase}${path}`;
}

async function buildHttpError(
  response: Response,
  path: string,
  init?: RequestInit,
): Promise<HttpError> {
  const fallbackMessage = `${init?.method ?? "GET"} ${path} failed: ${response.status}`;
  const contentType =
    response.headers?.get?.("content-type")?.toLowerCase() ?? "";

  if (contentType.includes("application/json")) {
    try {
      const payload = (await response.json()) as {
        message?: unknown;
        details?: unknown;
        code?: unknown;
      };
      if (typeof payload.message === "string" && payload.message.trim()) {
        return new HttpError(response.status, payload.message, payload.details, typeof payload.code === "string" ? payload.code : undefined);
      }
    } catch {
      // Ignore malformed error bodies and keep the fallback message.
    }
  }

  return new HttpError(response.status, fallbackMessage);
}

export async function requestText(
  apiBase: string,
  path: string,
  init?: RequestInit,
): Promise<string> {
  const response = await fetch(buildUrl(apiBase, path), init);

  if (!response.ok) {
    throw await buildHttpError(response, path, init);
  }

  return response.text();
}

export type HttpRequestInit = RequestInit & {
  priority?: "high" | "low" | "auto";
  /** Replay a safe request once on fetch failure, waiting for connectivity if offline. Requires a lifetime signal. */
  retryWhenOnline?: boolean;
};

function waitForOnline(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    window.addEventListener("online", () => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, { once: true, signal });
  });
}

export async function requestJson<T>(
  apiBase: string,
  path: string,
  init?: HttpRequestInit,
): Promise<T> {
  const url = buildUrl(apiBase, path);
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    if (!init?.retryWhenOnline || !init.signal || !(error instanceof TypeError)) {
      throw error;
    }
    // A dropped connection can fail fetch without changing the browser's online state.
    if (navigator.onLine === false) await waitForOnline(init.signal);
    init.signal.throwIfAborted();
    response = await fetch(url, init);
  }

  if (!response.ok) {
    throw await buildHttpError(response, path, init);
  }

  return (await response.json()) as T;
}

export async function requestVoid(
  apiBase: string,
  path: string,
  init?: RequestInit,
): Promise<void> {
  const response = await fetch(buildUrl(apiBase, path), init);

  if (!response.ok) {
    throw await buildHttpError(response, path, init);
  }
}

export async function requestBlob(
  apiBase: string,
  path: string,
  init?: RequestInit,
): Promise<Blob> {
  const response = await fetch(buildUrl(apiBase, path), init);

  if (!response.ok) {
    throw await buildHttpError(response, path, init);
  }

  return response.blob();
}
