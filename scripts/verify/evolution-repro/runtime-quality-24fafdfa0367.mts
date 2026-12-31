import { equal, rejects } from "node:assert/strict";
import { getTerminalConnectErrorDiagnostic } from "../../../frontend/src/features/terminal/connection/reconnect-policy.ts";
import { HttpError, requestJson } from "../../../frontend/src/services/http.ts";

const fingerprint = "qw-ev:24fafdfa0367ba04";
const path = "/api/terminal/session/fixture/ws-ticket";
const controller = new AbortController();
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });

// Match createTerminalWsTicket while the browser stays online through a transport reset.
function requestTicket() {
  return requestJson<{ ticket: string }>("", path, {
    method: "POST", priority: "high", signal: controller.signal, retryWhenOnline: true,
  });
}

const reset = new TypeError("Failed to fetch");
let attempts = 0;
globalThis.fetch = async (url, init) => {
  equal(url, path);
  equal(init?.method, "POST");
  equal(init?.signal, controller.signal);
  if (++attempts === 1) throw reset;
  return Response.json({ ticket: "fixture", expiresIn: 60 });
};

try {
  equal((await requestTicket()).ticket, "fixture");
} catch (error) {
  if (error !== reset) throw error;
  equal(attempts, 1);
  const { code } = getTerminalConnectErrorDiagnostic(error);
  equal(code, "NETWORK_ERROR");
  console.log(`REPRO_FAILED:${fingerprint}:${code}`);
  process.exit(42);
}
equal(attempts, 2);

attempts = 0;
globalThis.fetch = async () => { attempts++; throw reset; };
await rejects(requestTicket(), (error) => error === reset);
equal(attempts, 2);

attempts = 0;
await rejects(requestJson("", path, { method: "POST", signal: controller.signal }), (error) => error === reset);
equal(attempts, 1);
attempts = 0;
await rejects(requestJson("", path, { method: "POST", retryWhenOnline: true }), (error) => error === reset);
equal(attempts, 1);

attempts = 0;
globalThis.fetch = async () => { attempts++; return new Response(null, { status: 401 }); };
await rejects(requestTicket(), (error) => error instanceof HttpError && error.status === 401);
equal(attempts, 1);

attempts = 0;
globalThis.fetch = async () => { attempts++; controller.abort(); throw reset; };
await rejects(requestTicket(), { name: "AbortError" });
equal(attempts, 1);
console.log(`REPRO_PASSED:${fingerprint}`);
