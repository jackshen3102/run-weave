import { equal, ok } from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createHttpUpgradeRouter } from "../../../backend/src/server/http-upgrade-router.ts";
import { attachTerminalWebSocketServer } from "../../../backend/src/ws/terminal-server.ts";
import { getTerminalCloseDiagnostic } from "../../../frontend/src/features/terminal/connection/reconnect-policy.ts";
import { buildTerminalWsUrl } from "../../../frontend/src/features/terminal/connection/socket-transport.ts";

const fingerprint = "qw-ev:f22b0a4097eb4036";
const server = createServer();
const session = { id: "fixture", runtimeKind: "pty", status: "running" };
const runtime = {};
type Args = Parameters<typeof attachTerminalWebSocketServer>;
const sockets = attachTerminalWebSocketServer(
  createHttpUpgradeRouter(server),
  { getSession: () => session } as unknown as Args[1],
  {
    getRuntime: () => runtime,
    getOutputRecovery: () => undefined,
    getOutputScreen: () => undefined,
    ensureRecorder() {},
    attachClient() {},
    detachClient() {},
    subscribe: () => () => {},
  } as unknown as Args[2],
  { verifyTemporaryToken: () => true } as unknown as Args[3],
);

// Drive only the heartbeat clock. The upgrade, ping, pong and close are real.
const { setInterval } = globalThis;
const { now } = Date;
let tick: (() => void) | undefined;
const startedAt = now();
const deadline = AbortSignal.timeout(10_000);
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  ok(address && typeof address !== "string");
  globalThis.setInterval = ((callback: () => void, ms: number) => {
    if (ms === 15_000) tick = callback;
    return setInterval(callback, ms);
  }) as typeof setInterval;
  const url = buildTerminalWsUrl(`http://127.0.0.1:${address.port}`, session.id, "fixture", false);
  const client = new WebSocket(url);
  const closed = once(client, "close", { signal: deadline });
  const [hello] = await once(client, "message", { signal: deadline });
  equal(JSON.parse(hello.data).type, "connected");
  globalThis.setInterval = setInterval;
  const [peer] = sockets.clients;
  ok(peer && tick);
  const beat = tick;
  function advanceTo(elapsedMs: number) {
    Date.now = () => startedAt + elapsedMs;
    try { beat(); } finally { Date.now = now; }
  }

  // Suspend with a ping outstanding. On wake the timer runs before socket I/O.
  const wake = 4_033_622;
  advanceTo(15_000);
  advanceTo(wake);
  if (peer.readyState !== peer.OPEN) {
    const [event] = await closed;
    const failure = getTerminalCloseDiagnostic(event.code);
    equal(failure.code, "WS_CLOSE_1006");
    console.log(`REPRO_FAILED:${fingerprint}:${failure.code}`);
    process.exitCode = 42;
  } else {
    await once(peer, "pong", { signal: deadline });
    advanceTo(wake + 15_000);
    equal(peer.readyState, peer.OPEN);
    // A status reply can race the pong. Wait for liveness before the next tick.
    await once(peer, "pong", { signal: deadline });
    client.send(JSON.stringify({ type: "request-status" }));
    const [reply] = await once(client, "message", { signal: deadline });
    equal(JSON.parse(reply.data).status, "running");

    // An unresponsive peer cannot gain unlimited grace from repeated stalls.
    advanceTo(wake + 30_000);
    advanceTo(wake + 90_000);
    equal(peer.readyState, peer.OPEN);
    advanceTo(wake + 150_000);
    equal((await closed)[0].code, 1006);
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  globalThis.setInterval = setInterval;
  for (const peer of sockets.clients) peer.terminate();
  sockets.close();
  server.close();
}
