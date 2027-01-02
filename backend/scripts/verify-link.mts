// Integration probe, isolated keys and ephemeral Backend only. Never reads Stable state.
import assert from "node:assert/strict";
import { randomBytes, createHash, createPublicKey, verify } from "node:crypto";
import { on, once } from "node:events";
import {
  chmodSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import http from "node:http";
import https from "node:https";
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import WebSocket, { WebSocketServer } from "ws";
import { spawn as spawnPty } from "node-pty";
import { attachTerminalUpgradeHandler } from "../src/ws/terminal-upgrade";
import { ConnectionIdentityService } from "../src/auth/connection-identity";
import { createRequireAuth, requireLinkAuth } from "../src/auth/middleware";
import { attachLocalBrowserWebSocketServer } from "../src/ws/browser-local-server";
import {
  mountMobileRoutes,
  verifyMobileAccess,
} from "./verify-link-mobile.mts";
import { AuthService } from "../src/auth/service";
import { createAuthRouter } from "../src/routes/auth";
import { createConnectionIdentityRouter } from "../src/routes/connection-identity";
import { createHttpUpgradeRouter } from "../src/server/http-upgrade-router";
import { TerminalEventService } from "../src/terminal/state/terminal-event-service";
import { attachTerminalEventsWebSocketServer } from "../src/ws/terminal-events-server";

const fixture = process.argv[2];
const root = mkdtempSync(join(tmpdir(), "rw-link-verify-"));
const work = fixture ? resolve(fixture) : root;
const cwd = resolve(import.meta.dirname, "../../go/link");
const run = (cmd: string, ...args: string[]) =>
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "ignore", "inherit"] });
const token = () => randomBytes(32).toString("hex");
const password = token();
const auth = new AuthService({
  username: "qa",
  password,
  jwtSecret: token(),
  refreshCookieName: "qa",
  secureCookies: true,
  accessTokenTtlMs: 300000,
  refreshTokenTtlMs: 600000,
});
const session = await auth.login("qa", password, {
  clientType: "app",
  connectionId: "qa",
});
assert(session);
const identity = await ConnectionIdentityService.load(root);
const app = express();
app.use(requireLinkAuth(createRequireAuth(auth)));
app.use(express.json({ limit: "4mb" }));
app.use("/api/connection", createConnectionIdentityRouter(identity, auth));
app.use("/api/auth", createAuthRouter(auth));
// Mirror the two PATCH operations used while opening an iOS attention row.
// Echo bodies so the test also catches a gateway that consumes the stream.
const qaSession = "/api/terminal/session/abc12345";
const qaPanel = "31cf97ad-45d3-4951-933f-2d8b61fce4ca";
app.use(qaSession, (req, res) => {
  if (
    !auth.verifyToken((req.get("Authorization") ?? "").replace(/^Bearer /, ""))
  ) {
    res.sendStatus(401);
    return;
  }
  res.json({ method: req.method, path: req.path, body: req.body });
});
const mobile = await mountMobileRoutes(app, root, auth);
const backend = http.createServer(app);
const events = new TerminalEventService();
const upgrades = createHttpUpgradeRouter(backend);
const browser = attachLocalBrowserWebSocketServer(
  upgrades,
  mobile.browser,
  auth,
  null,
);
const wss = attachTerminalEventsWebSocketServer(upgrades, auth, events);
// Exercise both directions with a real PTY running a fixed text transform.
// No shell, production terminal state, or user input is involved.
const terminals = new WebSocketServer({ noServer: true });
attachTerminalUpgradeHandler(upgrades, terminals);
const terminalSessionId = "link-qa";
terminals.on("connection", (socket, request) => {
  const q = new URL(request.url!, "http://localhost").searchParams;
  if (
    q.get("terminalSessionId") !== terminalSessionId ||
    !auth.verifyTemporaryToken(q.get("token") ?? "", {
      tokenType: "terminal-ws",
      resource: { terminalSessionId },
    })
  ) {
    socket.close(1008);
    return;
  }
  const pty = spawnPty("/usr/bin/tr", ["a-z", "A-Z"], {
    cwd: root,
    env: { LC_ALL: "C" },
  });
  socket.once("close", () => pty.kill());
  socket.on("message", (data) => pty.write(data.toString()));
  pty.onData((data) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  });
});
const control = 29444,
  ingress = 29443;
const origin = "https://127.0.0.1:" + ingress;
let hub, link, ws, terminal;
try {
  if (!fixture) {
    for (const name of ["hub", "mac"]) {
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-keyout",
          name + ".key",
          "-out",
          name + ".pem",
          "-days",
          "1",
          "-subj",
          "/CN=127.0.0.1",
          "-addext",
          "subjectAltName=IP:127.0.0.1",
        ],
        { cwd: work, stdio: "ignore" },
      );
      chmodSync(join(work, name + ".key"), 0o600);
    }
    const secret = token();
    writeFileSync(join(work, "token"), secret, { mode: 0o600 });
    writeFileSync(
      join(work, "hub.json"),
      JSON.stringify({
        deviceId: "mac-qa",
        publicOrigin: origin,
        credentialHash: createHash("sha256").update(secret).digest("hex"),
        controlAddr: "127.0.0.1:" + control,
        ingressAddr: "127.0.0.1:" + ingress,
        certificate: "hub.pem",
        key: "hub.key",
      }),
    );
    run("go", "build", "-o", join(root, "hub"), "./cmd/runweave-hub");
    hub = spawn(join(root, "hub"), ["hub.json"], {
      cwd: work,
      stdio: "inherit",
    });
  }
  run("go", "build", "-o", join(root, "link"), "./cmd/runweave-link");
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const addr = backend.address();
  assert(addr && typeof addr !== "string");
  const start = {
    type: "start",
    v: 1,
    deviceId: "mac-qa",
    instanceId: token(),
    publicOrigin: origin,
    hubOrigin: "https://127.0.0.1:" + control,
    backendOrigin: "http://127.0.0.1:" + addr.port,
    credentialRef: "token",
    certificateRef: "mac.pem",
    keyRef: "mac.key",
    hubCA: "hub.pem",
  };
  const child = spawn(join(root, "link"), [], {
    cwd: work,
    stdio: ["pipe", "pipe", "inherit"],
  });
  link = child;
  const lines = createInterface({ input: child.stdout });
  let generation = "";
  const ready = new Promise<void>((ok, fail) => {
    lines.on("line", (raw) => {
      const event = JSON.parse(raw);
      console.log(event.state);
      if (event.state === "ready") {
        generation = event.generation;
        ok();
      }
    });
    child.once("exit", () => fail(new Error("Link exited before ready")));
  });
  link.stdin.write(JSON.stringify(start) + "\n");
  const limit = AbortSignal.timeout(12000);
  await Promise.race([
    ready,
    once(limit, "abort").then(() => {
      throw Error("registration timeout");
    }),
  ]);
  const ca = readFileSync(join(work, "mac.pem"));
  const get = (
    path: string,
    body?: object,
    bearer?: string,
    method = body ? "POST" : "GET",
    headers: Record<string, string> = {},
    direct = false,
  ) =>
    new Promise<{ status: number; body: string }>((ok, fail) => {
      const req = (direct ? http : https).request(
        (direct ? start.backendOrigin : origin) + path,
        {
          ca,
          agent: false,
          method,
          signal: AbortSignal.timeout(8000),
          headers: {
            ...headers,
            "X-Auth-Client": "app",
            "Content-Type": "application/json",
            ...(bearer ? { Authorization: "Bearer " + bearer } : {}),
          },
        },
        (res) => {
          let data = "";
          res.on("data", (x) => (data += x));
          res.on("end", () => ok({ status: res.statusCode!, body: data }));
        },
      );
      req.on("error", fail);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const nonce = randomBytes(32).toString("base64url");
  const probe = await get("/api/connection/probe", { version: 1, nonce });
  assert.equal(probe.status, 200);
  const proof = JSON.parse(probe.body);
  assert.equal(proof.identityId, identity.identity()!.identityId);
  assert(
    verify(
      null,
      Buffer.from(
        "runweave-connection-probe-v1\n" + proof.identityId + "\n" + nonce,
      ),
      createPublicKey({
        format: "jwk",
        key: { kty: "OKP", crv: "Ed25519", x: identity.identity()!.publicKey },
      }),
      Buffer.from(proof.signature, "base64url"),
    ),
  );
  assert.equal((await get("/api/auth/verify")).status, 401);
  assert.equal(
    (await get("/api/auth/verify", undefined, session.accessToken)).status,
    200,
  );
  assert.equal(
    (await get("/api/local/link", undefined, session.accessToken)).status,
    403,
  );
  assert.equal((await get("/api/auth/login", {})).status, 403);
  const pane = qaSession + "/panels/" + qaPanel;
  const patch = (url: string, body: object) =>
    get(url, body, session.accessToken, "PATCH");
  const ack = { acknowledgedCompletionRevision: 5 };
  const focus = { focus: true };
  for (const route of [pane, pane.replaceAll("-", "%2D")]) {
    const result = await patch(route, focus);
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), {
      method: "PATCH",
      path: route.slice(qaSession.length),
      body: focus,
    });
  }
  assert.deepEqual(JSON.parse((await patch(qaSession, ack)).body).body, ack);
  assert.equal((await get(qaSession, ack, undefined, "PATCH")).status, 401);
  assert.equal(
    (
      await get(
        qaSession + "/completion-viewed",
        { completionRevision: 5, panelIds: [qaPanel] },
        session.accessToken,
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await get(
        qaSession + "/questions?panelId=" + qaPanel,
        undefined,
        session.accessToken,
      )
    ).status,
    200,
  );
  for (const path of [
    "/api/server/status",
    "/internal/cdp-endpoint",
    "/test",
    "/api/auth/mobile-login",
    "/api/Auth/login/",
  ]) {
    assert.equal((await get(path, {}, session.accessToken)).status, 403);
  }
  assert.equal((await patch(qaSession, { pinned: true })).status, 200);
  await verifyMobileAccess(get, session.accessToken, origin, ca, addr.port);
  const rotated = await get("/api/auth/refresh", {
    refreshToken: session.refreshToken,
  });
  assert.equal(rotated.status, 200);
  const newAuth = JSON.parse(rotated.body);
  assert.equal(newAuth.sessionId, session.sessionId);
  assert.equal(
    (await get("/api/auth/verify", undefined, newAuth.accessToken)).status,
    200,
  );
  assert.equal(
    (await get("/api/auth/verify?extra=x", undefined, newAuth.accessToken))
      .status,
    403,
  );
  assert.equal(
    (await get("/api/terminal/session", {}, newAuth.accessToken)).status,
    201,
  );
  const ticket = auth.issueTemporaryToken({
    sessionId: session.sessionId,
    tokenType: "terminal-events-ws",
    resource: {},
    ttlMs: 15000,
  });
  ws = new WebSocket(
    origin.replace("https", "wss") +
      "/ws/terminal-events?after=&token=" +
      ticket.token,
    { ca, handshakeTimeout: 5000 },
  );
  const [first] = await once(ws, "message", {
    signal: AbortSignal.timeout(7000),
  });
  const welcome = JSON.parse(first.toString());
  assert.equal(welcome.type, "connected");
  assert.equal(welcome.streamId, events.getStreamId());
  const live = on(ws, "message", { signal: AbortSignal.timeout(5000) });
  const bell = events.record({
    kind: "terminal_bell",
    terminalSessionId,
    projectId: "qa",
    payload: { count: 1 },
  });
  for await (const [packet] of live) {
    const message = JSON.parse(packet.toString());
    if (message.type !== "terminal-event") continue;
    assert.equal(message.delivery, "live");
    assert.deepEqual(message.event, bell);
    break;
  }
  const openTerminal = async () => {
    const authTicket = auth.issueTemporaryToken({
      sessionId: session.sessionId,
      tokenType: "terminal-ws",
      resource: { terminalSessionId },
      ttlMs: 15000,
    });
    const socket = new WebSocket(
      origin.replace("https", "wss") +
        "/ws/terminal?terminalSessionId=" +
        terminalSessionId +
        "&token=" +
        authTicket.token,
      { ca, handshakeTimeout: 5000 },
    );
    await once(socket, "open");
    const marker = "check-" + token().slice(0, 8);
    let output = "";
    const received = new Promise<void>((resolve, reject) => {
      socket.on("message", (chunk) => {
        output += chunk.toString();
        if (output.includes(marker.toUpperCase())) resolve();
      });
      socket.once("error", reject);
    });
    socket.send(marker + "\r");
    await Promise.race([
      received,
      delay(5000, null, { ref: false }).then(() => {
        throw Error("PTY output timeout");
      }),
    ]);
    return socket;
  };
  terminal = await openTerminal();
  if (hub) {
    const previous = generation;
    const offline = Promise.all([once(terminal, "close"), once(hub, "exit")]);
    hub.kill();
    await Promise.race([
      offline,
      delay(5000, null, { ref: false }).then(() => {
        throw Error("Hub shutdown timeout");
      }),
    ]);
    hub = spawn(join(root, "hub"), ["hub.json"], {
      cwd: work,
      stdio: "inherit",
    });
    for (let n = 0; n < 120 && generation === previous; n++) await delay(100);
    assert.notEqual(generation, previous);
    terminal = await openTerminal();
    console.log("PASS: Hub restart, new generation, fresh PTY ticket");
  }
  const ended = once(link, "exit");
  const closed = once(terminal, "close");
  link.stdin.end();
  await Promise.race([
    Promise.all([ended, closed]),
    delay(6000, null, { ref: false }).then(() => {
      throw Error("EOF cleanup timeout");
    }),
  ]);
  assert.equal(link.exitCode, 0);
  console.log(
    "PASS: signed identity, app bearer (401/200) & refresh, blocked login & local routes, live WSS event, bidirectional PTY, EOF cleanup",
  );
} finally {
  terminal?.terminate();
  terminals.close();
  ws?.terminate();
  link?.kill();
  hub?.kill();
  browser.close();
  wss.close();
  backend.closeAllConnections();
  backend.close();
  await mobile.dispose();
  rmSync(root, { recursive: true, force: true });
}
