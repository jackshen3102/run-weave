import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  emptyConfiguration,
  initializeConfiguration,
} from "../../../packages/config-node/src/index.ts";
import { handleAgentHookEvent } from "../../../backend/src/app-server/handlers/agent-hook.ts";
import { createInternalTerminalCompletionRouter } from "../../../backend/src/routes/terminal/completion.ts";
import { createInternalTerminalAgentHookRouter } from "../../../backend/src/routes/terminal/state.ts";
import { resolveConversationTarget } from "../../../backend/src/terminal/application/conversation.ts";
import { installAgyHooks } from "../../../electron/src/hooks/hook-installer.ts";
import { installPackagedAgyHooks } from "../../../packages/agent-bridge/src/install-agy-hooks.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const resourcesDir = path.join(repoRoot, "electron", "resources");
const bridgeScript = path.join(repoRoot, "packages", "agent-bridge", "hooks", "runweave-hook-bridge.cjs");

function writeFile0600(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, { mode: 0o600 });
}

function cleanHookEnv(baseEnv, overrides) {
  const next = { ...baseEnv };
  for (const key of Object.keys(next)) {
    if (key.startsWith("RUNWEAVE_")) delete next[key];
  }
  delete next.TMUX;
  delete next.TMUX_PANE;
  return { ...next, ...overrides };
}

/**
 * Start a reparented `agy`-named helper (parent becomes PID 1 on POSIX) so
 * `readAgyIdentity()` observes one stable `agy` ancestor even when run inside `agy`.
 */
async function startAgyParentRunner(tmpRoot) {
  const agyBinary = path.join(tmpRoot, "agy");
  fs.symlinkSync(process.execPath, agyBinary);
  const readyFile = path.join(tmpRoot, "agy-runner.ready.json");
  const serverScript = path.join(tmpRoot, "agy-runner.cjs");
  writeFile0600(
    serverScript,
    `const http = require("node:http"), fs = require("node:fs"), { spawn } = require("node:child_process");
const readyFile = process.argv[2];
const server = http.createServer((req, res) => {
  if (req.url === "/shutdown") { res.writeHead(200); res.end("ok"); server.close(() => process.exit(0)); return; }
  let raw = ""; req.setEncoding("utf8");
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const { script, args, env, stdin } = JSON.parse(raw);
    const child = spawn(process.execPath, [script, ...(args || [])], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = ""; child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; }); child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (status) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ status, stdout, stderr })); });
    child.stdin.end(stdin || "");
  });
});
server.listen(0, "127.0.0.1", () => fs.writeFileSync(readyFile, JSON.stringify({ port: server.address().port, pid: process.pid })));
setTimeout(() => process.exit(0), 60000).unref();`,
  );
  const launcher = spawn(
    process.execPath,
    [
      "-e",
      `const { spawn } = require("node:child_process");
       spawn(${JSON.stringify(agyBinary)}, [${JSON.stringify(serverScript)}, ${JSON.stringify(readyFile)}], { detached: true, stdio: "ignore" }).unref();`,
    ],
    { stdio: "ignore" },
  );
  await new Promise((resolve, reject) => {
    launcher.on("error", reject);
    launcher.on("close", resolve);
  });
  const deadline = Date.now() + 5_000;
  let ready = null;
  while (Date.now() < deadline) {
    if (fs.existsSync(readyFile)) { ready = JSON.parse(fs.readFileSync(readyFile, "utf8")); break; }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!ready) throw new Error("Timed out starting reparented agy hook runner");
  return {
    async invoke(payload, env) {
      const res = await fetch(`http://127.0.0.1:${ready.port}/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ script: bridgeScript, args: ["--source", "agy"], env, stdin: JSON.stringify(payload) }),
      });
      return res.json();
    },
    async close() {
      await fetch(`http://127.0.0.1:${ready.port}/shutdown`).catch(() => undefined);
    },
  };
}

async function verifyAgyHookInstaller(tmpRoot) {
  const homeDir = path.join(tmpRoot, "installer-home");
  const hooksPath = path.join(homeDir, ".gemini", "config", "hooks.json");
  fs.mkdirSync(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
  writeFile0600(
    hooksPath,
    JSON.stringify({ thirdParty: { enabled: true, Stop: [{ type: "command", command: "/third-party/agy-hook", timeout: 5 }] } }, null, 2),
  );
  await installAgyHooks({ homeDir, resourcesDir });
  const firstInstall = JSON.parse(fs.readFileSync(hooksPath, "utf8"));
  assert.equal(firstInstall.thirdParty.Stop[0].command, "/third-party/agy-hook");
  assert.equal(firstInstall.runweave.enabled, true);
  for (const event of ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"]) {
    assert.ok(firstInstall.runweave[event], `installed agy hooks must define ${event}`);
  }
  assert.equal(fs.existsSync(`${hooksPath}.runweave-hook-backup`), true, "first agy hook install must create a backup");

  await installAgyHooks({ homeDir, resourcesDir });
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksPath, "utf8")), firstInstall, "second installAgyHooks must be idempotent");

  const corruptBytes = '{"broken": [}';
  const corruptHash = crypto.createHash("sha256").update(corruptBytes).digest("hex");
  writeFile0600(hooksPath, corruptBytes);
  await installAgyHooks({ homeDir, resourcesDir });
  assert.equal(
    crypto.createHash("sha256").update(fs.readFileSync(hooksPath, "utf8")).digest("hex"),
    corruptHash,
    "corrupted hooks.json must stay byte-for-byte untouched",
  );

  const packagedConfig = path.join(tmpRoot, "server-home", ".gemini", "config");
  const packagedHooksPath = path.join(packagedConfig, "hooks.json");
  const command = "/usr/bin/node '/tmp/installed Toolkit/hooks/runweave-hook-bridge.cjs'";
  assert.equal(await installPackagedAgyHooks(packagedConfig, command), "installed");
  const serverHooks = JSON.parse(fs.readFileSync(packagedHooksPath, "utf8"));
  assert.deepEqual(Object.keys(serverHooks.runweave), Object.keys(firstInstall.runweave));
  assert.equal(serverHooks.runweave.SessionStart[0].command, `${command} --source agy`);
  serverHooks.runweave.enabled = false;
  writeFile0600(packagedHooksPath, JSON.stringify(serverHooks));
  assert.equal(await installPackagedAgyHooks(packagedConfig, command), "already configured");
  assert.equal(JSON.parse(fs.readFileSync(packagedHooksPath, "utf8")).runweave.enabled, false);

  const thirdParty = JSON.stringify({ thirdParty: firstInstall.thirdParty });
  writeFile0600(packagedHooksPath, thirdParty);
  assert.equal(await installPackagedAgyHooks(packagedConfig, command), "installed");
  assert.deepEqual(JSON.parse(fs.readFileSync(packagedHooksPath, "utf8")).thirdParty, firstInstall.thirdParty);
  assert.equal(fs.readFileSync(`${packagedHooksPath}.runweave-hook-backup`, "utf8"), thirdParty);
  writeFile0600(packagedHooksPath, corruptBytes);
  assert.equal(await installPackagedAgyHooks(packagedConfig, command), "invalid configuration");
  assert.equal(fs.readFileSync(packagedHooksPath, "utf8"), corruptBytes);
}

function createFixtureHarness(session, panel) {
  const manager = {
    feishuNotifications: { beginTurn: async () => {} },
    getSession: (id) => (id === session.id ? session : undefined),
    getPanel: (id) => (id === panel.id ? panel : undefined),
    getPanelWorkspace: (id) => (id === session.id ? { activePanelId: panel.id } : undefined),
    listPanels: (id) => (id === session.id ? [panel] : []),
    hasPanelAgentOperationGeneration: () => false,
    getPanelAgentOperationGeneration: () => null,
    getRecentAgentActivity: () => null,
    upsertPanel: async (next) => Object.assign(panel, next),
    stateCoordinator: {
      setPanelTerminalState: async ({ terminalState }) => {
        panel.terminalState = terminalState;
        session.terminalState = terminalState;
        return { panel, sessionState: terminalState };
      },
    },
    updatePanelThreadId: async (_id, threadId, provider) => {
      panel.threadId = threadId ?? undefined;
      panel.threadProvider = provider ?? undefined;
    },
    updatePanelLastThread: async (_id, threadId, status, updatedAt, provider) => {
      Object.assign(panel, { lastThreadId: threadId, lastThreadStatus: status, lastThreadUpdatedAt: updatedAt, lastThreadProvider: provider });
    },
    updatePanelPreview: async () => {},
    updateSessionThreadId: async (_id, threadId, provider, _pi, _claude, agy) => {
      Object.assign(session, { threadId: threadId ?? undefined, threadProvider: provider ?? undefined, ...(agy ? { agy } : {}) });
      return session;
    },
    updateSessionLastThread: async (_id, threadId, status, updatedAt, provider) => {
      Object.assign(session, { lastThreadId: threadId, lastThreadStatus: status, lastThreadUpdatedAt: updatedAt, lastThreadProvider: provider });
    },
    updateSessionPreview: async () => {},
    acknowledgeSessionCompletion: async () => {},
    notifyConversationChanged: () => {},
  };
  const stateService = {
    getCurrent: () => session.terminalState,
    setAggregatedPanelAgentHookState: (_id, next) => { session.terminalState = next; return next; },
  };
  return { manager, stateService };
}

export async function verifyAgyHookBridgePipeline() {
  const express = createRequire(new URL("../../../backend/package.json", import.meta.url))("express");
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rw-agy-bridge-verify-")));
  try {
    await verifyAgyHookInstaller(tmpRoot);
    const homeDir = path.join(tmpRoot, "runtime-home");
    const configRoot = path.join(tmpRoot, "config");
    const agyConfigDir = path.join(homeDir, ".gemini", "antigravity-cli");
    const brainDir = path.join(agyConfigDir, "brain");
    const workDir = path.join(tmpRoot, "repo");
    for (const dir of [configRoot, brainDir, workDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const configContext = { kind: "dev", instanceId: "agy-bridge-verify", configRoot };
    const config = emptyConfiguration(configContext);
    writeFile0600(path.join(configRoot, "settings.yaml"), JSON.stringify(config));
    initializeConfiguration(configContext).requireDomain("agents.agy");
    const previousAgyConfigDir = process.env.RUNWEAVE_AGY_CONFIG_DIR;
    process.env.RUNWEAVE_AGY_CONFIG_DIR = agyConfigDir;

    const c1 = "aaaaaaaa-1111-4111-8111-111111111111";
    const sub1 = "bbbbbbbb-2222-4222-8222-222222222222";
    const c1TruncatedPath = path.join(brainDir, c1, ".system_generated", "logs", "transcript.jsonl");
    const c1FullPath = path.join(brainDir, c1, ".system_generated", "logs", "transcript_full.jsonl");
    const subTranscriptPath = path.join(brainDir, sub1, ".system_generated", "logs", "transcript.jsonl");
    writeFile0600(c1TruncatedPath, `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "TRUNCATED_SUMMARY", truncated_fields: ["content"], created_at: "2026-11-29T12:00:00.000Z" })}\n`);
    writeFile0600(c1FullPath, `${JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "FULL_TRANSCRIPT_REPLY_MARKER", created_at: "2026-11-29T12:00:00.000Z" })}\n`);
    writeFile0600(path.join(brainDir, c1, ".system_generated", "subagents", `${sub1}.json`), JSON.stringify({ conversationId: sub1 }));
    writeFile0600(path.join(brainDir, sub1, ".system_generated", "messages", "0001-spawn.json"), JSON.stringify({ sender: c1, recipient: sub1, content: "subagent task" }));
    writeFile0600(subTranscriptPath, "");

    const completionPayloads = [];
    const appServerEvents = [];
    const panel = { id: "panel-agy-bridge", terminalSessionId: "session-agy-bridge", tmuxPaneId: "%42", status: "running", activeCommand: "agy", terminalState: { state: "agent_starting", agent: "agy" } };
    const session = { id: "session-agy-bridge", projectId: "project-agy-bridge", status: "running", activeCommand: "agy", terminalState: { state: "agent_starting", agent: "agy" }, completionRevision: 0 };
    const { manager, stateService } = createFixtureHarness(session, panel);

    const backendApp = express();
    backendApp.use(express.json());
    backendApp.use("/internal/terminal/agent-hook", createInternalTerminalAgentHookRouter({ terminalSessionManager: manager, terminalStateService: stateService, hookToken: "bridge-token" }));
    backendApp.use("/internal/terminal-completion", createInternalTerminalCompletionRouter({
      terminalSessionManager: manager,
      completionEventService: { record: async (payload) => { completionPayloads.push(payload); return { id: `comp-${completionPayloads.length}`, terminalSessionId: session.id, kind: "completion", payload }; } },
      hookToken: "bridge-token",
    }));
    const backendServer = await new Promise((resolve) => { const l = backendApp.listen(0, "127.0.0.1", () => resolve(l)); });

    const appServer = createServer((req, res) => {
      let body = ""; req.setEncoding("utf8");
      req.on("data", (c) => { body += c; });
      req.on("end", async () => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, service: "runweave-app-server", protocolVersion: 1, pid: process.pid, version: "0.1.0", environment: configContext }));
          return;
        }
        if (req.url === "/events") {
          const envelope = { id: String(appServerEvents.length + 1), version: 1, createdAt: new Date().toISOString(), ...JSON.parse(body) };
          appServerEvents.push(envelope);
          if (envelope.kind === "agent.hook") await handleAgentHookEvent(envelope, { terminalSessionManager: manager, terminalStateService: stateService });
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ event: envelope }));
          return;
        }
        res.writeHead(404); res.end();
      });
    });
    await new Promise((resolve) => appServer.listen(0, "127.0.0.1", resolve));

    const runner = await startAgyParentRunner(tmpRoot);
    try {
      const backendPort = backendServer.address().port;
      const appServerPort = appServer.address().port;

      const extPreTool = await runner.invoke({ hookEventName: "PreToolUse", conversationId: c1, toolName: "read_file" }, cleanHookEnv(process.env, { HOME: homeDir }));
      assert.equal(extPreTool.status, 0);
      assert.deepEqual(JSON.parse(extPreTool.stdout), { decision: "allow" });
      const extStop = await runner.invoke({ hookEventName: "Stop", conversationId: c1 }, cleanHookEnv(process.env, { HOME: homeDir }));
      assert.equal(extStop.status, 0);
      assert.deepEqual(JSON.parse(extStop.stdout), {});
      assert.equal(appServerEvents.length, 0);
      assert.equal(completionPayloads.length, 0);

      const managedEnv = cleanHookEnv(process.env, {
        HOME: homeDir,
        TMUX_PANE: panel.tmuxPaneId,
        RUNWEAVE_RUNTIME_KIND: configContext.kind,
        RUNWEAVE_RUNTIME_INSTANCE_ID: configContext.instanceId,
        RUNWEAVE_RUNTIME_CONFIG_ROOT: configContext.configRoot,
        RUNWEAVE_APP_SERVER_URL: `http://127.0.0.1:${appServerPort}`,
        RUNWEAVE_APP_SERVER_TOKEN: "app-token",
        RUNWEAVE_HOOK_ENDPOINT: `http://127.0.0.1:${backendPort}/internal/terminal/agent-hook`,
        RUNWEAVE_COMPLETION_HOOK_ENDPOINT: `http://127.0.0.1:${backendPort}/internal/terminal-completion`,
        RUNWEAVE_HOOK_TOKEN: "bridge-token",
        RUNWEAVE_TERMINAL_SESSION_ID: session.id,
        RUNWEAVE_TERMINAL_PANEL_ID: panel.id,
        RUNWEAVE_PROJECT_ID: session.projectId,
        RUNWEAVE_HOOK_SUPPRESS_DESKTOP_NOTIFY: "1",
      });

      const startRes = await runner.invoke({ hookEventName: "SessionStart", conversationId: c1, transcriptPath: c1TruncatedPath, cwd: workDir, modelName: "gemini-4-neon-high" }, managedEnv);
      assert.equal(startRes.status, 0);
      assert.deepEqual(JSON.parse(startRes.stdout), {});
      assert.equal(panel.terminalState.state, "agent_idle");
      assert.equal(resolveConversationTarget(manager, session.id, panel.id).target?.threadId, c1);
      assert.equal(JSON.parse(fs.readFileSync(path.join(brainDir, c1, ".runweave-agy-meta.json"), "utf8")).cwd, workDir);

      const preInvRes = await runner.invoke({ hookEventName: "PreInvocation", conversationId: c1, transcriptPath: c1TruncatedPath, cwd: workDir }, managedEnv);
      assert.equal(preInvRes.status, 0);
      assert.deepEqual(JSON.parse(preInvRes.stdout), {});
      assert.equal(panel.terminalState.state, "agent_running");

      const questionRes = await runner.invoke({ hookEventName: "PreToolUse", conversationId: c1, transcriptPath: c1TruncatedPath, tool_name: "ask_question", tool_use_id: "agy-q-1" }, managedEnv);
      assert.equal(questionRes.status, 0);
      assert.deepEqual(JSON.parse(questionRes.stdout), { decision: "allow" });
      assert.equal(panel.pendingAgyQuestion?.conversationId, c1);
      assert.equal(appServerEvents.at(-1)?.payload?.toolName, "ask_question");
      assert.equal(appServerEvents.at(-1)?.payload?.agy?.conversationId, c1);

      const eventsBeforeSub = appServerEvents.length;
      for (const hookEventName of ["SessionStart", "PreInvocation", "Stop"]) {
        const subRes = await runner.invoke({ hookEventName, conversationId: sub1, transcriptPath: subTranscriptPath, terminationReason: "NO_TOOL_CALL", fullyIdle: true }, managedEnv);
        assert.equal(subRes.status, 0);
        assert.deepEqual(JSON.parse(subRes.stdout), {});
      }
      assert.equal(appServerEvents.length, eventsBeforeSub, "subagent hooks must be filtered by hook bridge");
      assert.equal(completionPayloads.length, 0);
      assert.equal(panel.terminalState.state, "agent_running");

      const partialStop = await runner.invoke({ hookEventName: "Stop", conversationId: c1, transcriptPath: c1TruncatedPath, terminationReason: "NO_TOOL_CALL", fullyIdle: false }, managedEnv);
      assert.equal(partialStop.status, 0);
      assert.deepEqual(JSON.parse(partialStop.stdout), {});
      assert.equal(completionPayloads.length, 0);

      const cancelStop = await runner.invoke({ hookEventName: "Stop", conversationId: c1, transcriptPath: c1TruncatedPath, terminationReason: "USER_CANCELED", fullyIdle: true }, managedEnv);
      assert.equal(cancelStop.status, 0);
      assert.deepEqual(JSON.parse(cancelStop.stdout), {});
      assert.equal(panel.terminalState.state, "agent_idle");
      assert.equal(completionPayloads.length, 0);

      await runner.invoke({ hookEventName: "PreInvocation", conversationId: c1, transcriptPath: c1TruncatedPath }, managedEnv);
      assert.equal(panel.terminalState.state, "agent_running");
      const finalStop = await runner.invoke({ hookEventName: "Stop", conversationId: c1, transcriptPath: c1TruncatedPath, terminationReason: "NO_TOOL_CALL", fullyIdle: true }, managedEnv);
      assert.equal(finalStop.status, 0);
      assert.deepEqual(JSON.parse(finalStop.stdout), {});
      assert.equal(panel.terminalState.state, "agent_idle");
      assert.equal(panel.pendingAgyQuestion, undefined);
      assert.equal(completionPayloads.length, 1);
      assert.equal(completionPayloads[0].summary, "FULL_TRANSCRIPT_REPLY_MARKER", "hook bridge must read transcript_full.jsonl ahead of truncated transcript.jsonl");

      console.log("AGY hook-bridge pipeline: installer, external silent allow, App Server forwarding, ask_question attention, subagent filter, and transcript_full reply extraction passed");
    } finally {
      if (previousAgyConfigDir === undefined) delete process.env.RUNWEAVE_AGY_CONFIG_DIR;
      else process.env.RUNWEAVE_AGY_CONFIG_DIR = previousAgyConfigDir;
      await runner.close();
      backendServer.closeAllConnections();
      await new Promise((resolve, reject) => backendServer.close((e) => (e ? reject(e) : resolve())));
      await new Promise((resolve) => appServer.close(resolve));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  void verifyAgyHookBridgePipeline().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
