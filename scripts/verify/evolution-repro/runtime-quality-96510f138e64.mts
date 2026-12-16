import { equal, rejects } from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { getTerminalConnectErrorDiagnostic } from "../../../frontend/src/features/terminal/connection/reconnect-policy.ts";
import { HttpError, requestJson } from "../../../frontend/src/services/http.ts";

const fingerprint = "qw-ev:96510f138e64def2";
const browser = new EventTarget();
const network = { onLine: false };
Object.defineProperty(globalThis, "navigator", { value: network, configurable: true });
Object.defineProperty(globalThis, "window", { value: browser, configurable: true });

const path = "/api/terminal/session/fixture/ws-ticket";
const offline = new TypeError("Failed to fetch");
let attempts = 0;
globalThis.fetch = async (url, init) => {
  equal(url, path);
  equal(init?.method, "POST");
  attempts++;
  if (!network.onLine) throw offline;
  return Response.json({ expiresIn: 60 });
};

function requestTicket(signal: AbortSignal) {
  return requestJson<{ expiresIn: number }>("", path, {
    method: "POST", priority: "high", signal, retryWhenOnline: true,
  });
}

const result = requestTicket(new AbortController().signal).catch((error: unknown) => {
  if (error !== offline) throw error;
  return getTerminalConnectErrorDiagnostic(error);
});
await setImmediate();
equal(attempts, 1);
network.onLine = true;
browser.dispatchEvent(new Event("online"));
const outcome = await result;
if ("code" in outcome) {
  equal(outcome.code, "NETWORK_ERROR");
  console.log(`REPRO_FAILED:${fingerprint}:${outcome.code}`);
  process.exit(42);
}
equal(outcome.expiresIn, 60);
equal(attempts, 2);

network.onLine = false;
const cancelled = new AbortController();
const pending = requestTicket(cancelled.signal);
await setImmediate();
cancelled.abort();
await rejects(pending, { name: "AbortError" });
network.onLine = true;
browser.dispatchEvent(new Event("online"));
await setImmediate();
equal(attempts, 3);

globalThis.fetch = async () => { throw offline; };
await rejects(requestTicket(new AbortController().signal), (error) => error === offline);
network.onLine = false;
await rejects(requestJson("", path, { method: "POST" }), (error) => error === offline);
globalThis.fetch = async () => new Response(null, { status: 401 });
await rejects(requestTicket(new AbortController().signal), (error) => error instanceof HttpError && error.status === 401);
console.log(`REPRO_PASSED:${fingerprint}`);
