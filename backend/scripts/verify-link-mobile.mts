// Exercise real mobile handlers with temporary files, sessions and stores.
// The API domain probes below test transport parity, not feature behavior.
import assert from "node:assert/strict";
import { on, once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import express from "express";
import WebSocket from "ws";
import { createRequireAuth } from "../src/auth/middleware";
import type { AuthService } from "../src/auth/service";
import {
  ConfigurationStore,
  emptyConfiguration,
  initializeConfiguration,
  setConfigurationValue,
} from "@runweave/config-node";
import { createLocalBrowserCapabilitiesRouter } from "../src/routes/browser-local";
import { LocalBrowserService } from "../src/browser-local/service";
import { createHtmlPreviewRouter } from "../src/routes/prototype/html-preview";
import { createScheduledTasksRouter } from "../src/routes/scheduled-tasks";
import { registerTerminalQuickInputRoutes } from "../src/routes/terminal/input/quick";
import { registerTerminalPreviewRoutes } from "../src/routes/terminal/preview/index";
import { registerTerminalHtmlPreviewRoutes } from "../src/routes/terminal/preview/html";
import {
  registerTerminalVideoPreviewRoutes,
  createVideoPreviewRouter,
} from "../src/routes/terminal/preview/video";
import { ScheduledTaskService } from "../src/scheduled-tasks/service";
import { ScheduledTaskStore } from "../src/scheduled-tasks/storage/store";
import { isLocalDirectHttpRequest } from "../src/server/local-request";
import type { TerminalSessionManager } from "../src/terminal/manager/manager";
import { LowDbTerminalQuickInputStore } from "../src/terminal/quick-input/lowdb-store";
import { TerminalQuickInputService } from "../src/terminal/quick-input/service";

const projectId = "wt:cHJvamVjdA:d3QtMQ";
const filename = "示例+1;2.txt";
export async function mountMobileRoutes(app: express.Express, root: string, auth: AuthService) {
  const context = { kind: "dev" as const, instanceId: "link-qa", configRoot: root };
  const config = emptyConfiguration(context);
  setConfigurationValue(config, "scheduledTasks.quickInputDefaults.model", "qa");
  new ConfigurationStore(context).initialize(config);
  initializeConfiguration(context);
  const path = join(root, "project");
  mkdirSync(path);
  writeFileSync(join(path, filename), "before");
  writeFileSync(join(path, "large.txt"), "0123456789abcdef".repeat(24 << 10));
  writeFileSync(join(path, "index.html"), "<p>preview</p>");
  writeFileSync(join(path, "movie.mp4"), "0000ftyp0000");
  const manager = {
    getProject: (id: string) => (id === projectId ? { id, name: "QA", path } : undefined),
    resolveParentProjectId: () => projectId,
  } as unknown as TerminalSessionManager;
  const quick = new LowDbTerminalQuickInputStore(join(root, "inputs.json"));
  await quick.initialize();
  const store = await ScheduledTaskStore.create({ databasePath: join(root, "tasks.sqlite"), env: {} });
  const tasks = new ScheduledTaskService(store, manager, {
    enabled: true,
    providers: [{ provider: "agy", available: true }],
    taskContextVersion: 2,
    limits: { maxConcurrentRuns: 1, timeoutMs: 1000, maxOutputBytes: 1000 },
  });
  const router = express.Router();
  registerTerminalPreviewRoutes(router, manager);
  registerTerminalHtmlPreviewRoutes(router, manager, auth);
  registerTerminalVideoPreviewRoutes(router, manager, auth);
  registerTerminalQuickInputRoutes(router, new TerminalQuickInputService(quick), tasks);
  app.all("/api/:domain/link-probe", (req, res) => {
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(
        ([key]) =>
          (key.startsWith("x-") && key !== "x-runweave-link" && key !== "x-forwarded-proto") ||
          key === "idempotency-key",
      ),
    );
    res.json({
      url: req.originalUrl,
      method: req.method,
      size: req.body?.data?.length,
      headers,
      local: isLocalDirectHttpRequest(req),
    });
  });
  app.use("/api/terminal", createRequireAuth(auth), router);
  app.use("/api/scheduled-tasks", createRequireAuth(auth), createScheduledTasksRouter(tasks));
  app.use("/html-preview", createHtmlPreviewRouter(manager, auth));
  app.use("/video-preview", createVideoPreviewRouter(manager, auth));
  // No shell or task runtime is attached. Runs stay queued in the temporary DB.
  app.post("/api/terminal/session", createRequireAuth(auth), (_req, res) => res.sendStatus(201));
  const browser = new LocalBrowserService((_, terminal) => terminal === "link-qa");
  app.use("/api/browser/local", createRequireAuth(auth), createLocalBrowserCapabilitiesRouter(auth, browser));
  app.get("/qa-page", (_req, res) => res.type("text").send("Link browser ready"));
  return {
    browser,
    dispose: async () => {
      browser.dispose();
      await store.dispose();
      await quick.dispose();
    },
  };
}

type Request = (
  path: string,
  body?: object,
  token?: string,
  method?: string,
  headers?: Record<string, string>,
  direct?: boolean,
) => Promise<{ status: number; body: string }>;

export async function verifyMobileAccess(
  request: Request,
  token: string,
  origin: string,
  ca: Buffer,
  port: number,
) {
  const api = async (path: string, body?: object, method?: string, status = 200) => {
    const result = await request(path, body, token, method);
    assert.equal(result.status, status, path);
    return result.body && JSON.parse(result.body);
  };
  const compare = async (path: string) => {
    const direct = await request(path, undefined, token, "GET", {}, true);
    assert.equal(direct.status, 200, path);
    assert.deepEqual(await request(path, undefined, token), direct, path);
    return JSON.parse(direct.body);
  };
  const preview = "/api/terminal/project/" + projectId.replaceAll(":", "%3A") + "/preview/";
  const directory = await compare(preview + "directory?limit=400&path=");
  assert(directory.entries.some((entry: { path: string }) => entry.path === filename));
  const file = preview + "file?path=" + encodeURIComponent(filename).replace("%3B", ";");
  const before = await compare(file);
  assert.equal(before.content, "before");
  // Cover a multi-record TLS response on a non-persistent connection.
  const large = await compare(preview + "file?path=large.txt");
  assert.equal(large.content.length, 384 << 10);
  await api(preview + "file", { path: filename, content: "after", expectedMtimeMs: before.mtimeMs }, "PUT");
  assert.equal((await compare(file)).content, "after");
  await api(preview + "file", { path: filename, content: "stale", expectedMtimeMs: 0 }, "PUT", 409);
  assert.equal((await request(file)).status, 401);
  const quick = "/api/terminal/quick-inputs";
  const created = await api(
    quick,
    { title: "demo", data: "echo demo", mode: "line", projectId: null, source: "ios_quick_reply" },
    "POST",
    201,
  );
  const list = quick + "?kind=pinned&scope=global&order=manual&limit=100";
  assert.equal((await compare(list)).items[0].id, created.id);
  const item = quick + "/" + created.id.replaceAll("-", "%2D");
  await api(item, { title: "updated", expectedUpdatedAt: created.updatedAt }, "PATCH");
  assert.equal((await api(item + "/used", {})).title, "updated");
  const current = (await compare(list)).items[0];
  const run = () =>
    request(item + "/run", { projectId, expectedInputUpdatedAt: current.updatedAt }, token, "POST", {
      "Idempotency-Key": "single-qa-run",
      "X-Runweave-Task-Context-Version": "2",
    });
  const first = await run();
  assert.equal(first.status, 202, first.body);
  assert.equal(JSON.parse((await run()).body).id, JSON.parse(first.body).id);
  await api(item, undefined, "DELETE", 204);
  assert.deepEqual((await compare(list)).items, []);
  assert.equal((await compare("/api/scheduled-tasks/capabilities")).taskContextVersion, 2);
  const runs = await compare("/api/scheduled-tasks/runs?source=quick-input&limit=100");
  assert.equal(runs.items.length, 1);
  assert.equal(runs.items[0].id, JSON.parse(first.body).id);
  const html = await api(preview + "html-ticket", { path: "index.html" });
  assert.equal((await request(html.path)).body, "<p>preview</p>");
  const video = await api(preview + "video-ticket", { path: "movie.mp4" });
  const part = await request(video.path, undefined, undefined, "GET", { Range: "bytes=4-7" });
  assert.deepEqual(part, { status: 206, body: "ftyp" });
  assert.equal((await request(video.path.replace(/preview\/[^/]+/, "preview/invalid"))).status, 401);
  console.log(
    "PASS: direct vs Link file read/write, quick-input CRUD, idempotent task enqueue, ticketed HTML and video ranges",
  );

  await verifyTransport(request, token);
  await compare("/api/browser/local/capabilities");
  await verifyBrowser(origin, token, ca, port);
}

async function verifyTransport(request: Request, token: string) {
  const ios = resolve(import.meta.dirname, "../../packages/app-ios/Sources/RunweaveIOS");
  const sources = readdirSync(ios, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".swift"))
    .map((name) => readFileSync(join(ios, name), "utf8"))
    .join("\n");
  const domains = new Set([...sources.matchAll(/"\/api\/([a-z0-9-]+)/g)].map((m) => m[1]));
  assert(domains.delete("auth") && domains.has("terminal") && domains.has("scheduled-tasks"));
  const names = new Set([...sources.matchAll(/"(X-[a-z0-9-]+|Idempotency-Key)"/gi)].map((m) => m[1]));
  const headers = Object.fromEntries([...names].map((name) => [name, "qa"]));
  const sockets = new Set([...sources.matchAll(/"\/ws\/([a-z0-9-]+)/g)].map((m) => m[1]));
  assert.deepEqual(
    sockets,
    new Set(["terminal", "terminal-events", "browser-local"]),
    "Exercise new iOS sockets via Hub",
  );
  const methods = ["GET", "POST", "PATCH", "PUT", "DELETE"];
  for (const domain of domains) {
    const path = "/api/" + domain + "/link-probe?q=a%2Bb;z&tag=x&tag=y";
    for (const method of methods) {
      const direct = await request(path, undefined, token, method, headers, true);
      const link = await request(path, undefined, token, method, headers);
      assert.equal(direct.status, 200, path);
      assert.equal(link.status, 200, path);
      assert.deepEqual(JSON.parse(link.body), { ...JSON.parse(direct.body), local: false });
    }
  }
  const future = "/api/new-feature/link-probe";
  assert.equal((await request(future)).status, 401);
  assert.equal((await request(future, {}, "invalid")).status, 401);
  assert.equal(
    (await request(future, undefined, token, "GET", { Origin: "https://example.invalid" })).status,
    403,
  );
  const untrusted = await request(future, undefined, token, "GET", {
    "X-Forwarded-For": "127.0.0.1",
    "X-Runweave-Server-Token": "private",
  });
  assert.deepEqual(JSON.parse(untrusted.body).headers, { "x-auth-client": "app" });
  const data = "a".repeat(3 << 20);
  const upload = await request(future, { data }, token);
  assert.equal(upload.status, 200);
  assert.equal(JSON.parse(upload.body).size, data.length);
  console.log(
    "PASS: %d iOS API domains × %d methods, new API, %d headers and 3 MiB upload",
    domains.size,
    methods.length,
    names.size,
  );
}

async function verifyBrowser(origin: string, token: string, ca: Buffer, port: number) {
  const url = origin.replace("https", "wss") + "/ws/browser-local";
  for (const [headers, status] of [
    [{}, 403],
    [{ Authorization: "Bearer invalid" }, 401],
  ] as const) {
    const rejected = new WebSocket(url, { ca, headers, handshakeTimeout: 5000 });
    await assert.rejects(once(rejected, "open"), new RegExp("Unexpected server response: " + status));
  }
  const socket = new WebSocket(url, {
    ca,
    headers: { Authorization: "Bearer " + token },
    handshakeTimeout: 5000,
  });
  try {
    const signal = AbortSignal.timeout(6000);
    await once(socket, "open", { signal });
    socket.send(
      JSON.stringify({
        type: "open",
        version: 1,
        terminalSessionId: "link-qa",
        browserSessionId: "qa",
        host: "localhost",
        secure: false,
        port,
      }),
    );
    const [message] = await once(socket, "message", { signal });
    assert.equal(JSON.parse(message.toString()).type, "ready");
    socket.send(Buffer.from("GET /qa-page HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"));
    let page = "";
    for await (const [chunk] of on(socket, "message", { signal })) {
      page += chunk.toString();
      if (page.includes("Link browser ready")) break;
    }
  } finally {
    socket.terminate();
  }
  console.log("PASS: browser WS missing/invalid credentials rejected and authenticated page read");
}
