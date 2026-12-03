import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  emptyConfiguration,
  initializeConfiguration,
} from "../../../packages/config-node/src/index.ts";
import { createInternalTerminalCompletionRouter } from "../../../backend/src/routes/terminal/completion.ts";
import { createInternalTerminalAgentHookRouter } from "../../../backend/src/routes/terminal/state.ts";
import { resolveConversationTarget } from "../../../backend/src/terminal/application/conversation.ts";

function writeFixture(target, content) {
  fs.writeFileSync(target, content, { mode: 0o600 });
}

export async function verifyAgyNativeLifecycle() {
  const backendRequire = createRequire(
    new URL("../../../backend/package.json", import.meta.url),
  );
  const express = backendRequire("express");
  const Database = backendRequire("better-sqlite3");
  const { isAgySubagentConversation } = createRequire(import.meta.url)(
    "../../../packages/agent-bridge/hooks/runweave-hook-agy.cjs",
  );

  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rw-agy-verify-"));
  const configRoot = path.join(fixtureRoot, "config");
  const agyConfigDir = path.join(fixtureRoot, "agy");
  const brainDir = path.join(agyConfigDir, "brain");
  fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(brainDir, { recursive: true, mode: 0o700 });

  const configContext = {
    kind: "dev",
    instanceId: "agy-verify",
    configRoot,
  };
  const config = emptyConfiguration(configContext);
  config.agents = {
    ...config.agents,
    agy: { configDirectory: agyConfigDir },
  };
  writeFixture(path.join(configRoot, "settings.yaml"), JSON.stringify(config));
  initializeConfiguration(configContext).requireDomain("agents.agy");

  const c1 = "11111111-1111-4111-8111-111111111111";
  const c2 = "22222222-2222-4222-8222-222222222222";
  const c3 = "33333333-3333-4333-8333-333333333333";
  const subagent = "44444444-4444-4444-8444-444444444444";
  const workflowChild = "55555555-5555-4555-8555-555555555555";

  const db = new Database(path.join(agyConfigDir, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  const insertSummary = db.prepare(
    "INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, nesting_depth) VALUES (?, ?, ?)",
  );
  insertSummary.run(c1, "", 0);
  insertSummary.run(c2, "", 0);
  insertSummary.run(c3, "", 0);
  db.prepare(
    "INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)",
  ).run(workflowChild, c1);
  db.close();

  // Filesystem-only subagent with >25 later background task messages to ensure
  // earliest spawn message is still detected before DB flush.
  const c1SubagentsDir = path.join(brainDir, c1, ".system_generated", "subagents");
  const subMessagesDir = path.join(brainDir, subagent, ".system_generated", "messages");
  const subLogsDir = path.join(brainDir, subagent, ".system_generated", "logs");
  fs.mkdirSync(c1SubagentsDir, { recursive: true });
  fs.mkdirSync(subMessagesDir, { recursive: true });
  fs.mkdirSync(subLogsDir, { recursive: true });
  writeFixture(
    path.join(c1SubagentsDir, `${subagent}.json`),
    JSON.stringify({ conversationId: subagent }),
  );
  const spawnMsgPath = path.join(subMessagesDir, "zzzz-spawn.json");
  writeFixture(
    spawnMsgPath,
    JSON.stringify({ sender: c1, recipient: subagent, content: "research task" }),
  );
  fs.utimesSync(spawnMsgPath, new Date(1_000_000), new Date(1_000_000));
  for (let i = 0; i < 30; i += 1) {
    const taskMsgPath = path.join(
      subMessagesDir,
      `aaaa-task-${String(i).padStart(2, "0")}.json`,
    );
    writeFixture(
      taskMsgPath,
      JSON.stringify({
        sender: `${subagent}/task-${i}`,
        recipient: subagent,
        content: "bg task done",
      }),
    );
    fs.utimesSync(
      taskMsgPath,
      new Date(2_000_000 + i * 1000),
      new Date(2_000_000 + i * 1000),
    );
  }
  const subTranscriptPath = path.join(subLogsDir, "transcript_full.jsonl");
  writeFixture(subTranscriptPath, "");
  assert.equal(
    isAgySubagentConversation(
      { conversationId: subagent, transcriptPath: subTranscriptPath },
      subagent,
    ),
    true,
    "hook bridge must detect subagent even after >20 background task messages",
  );

  let feishuTurns = 0;
  let completions = 0;
  const panel = {
    id: "panel-agy-main",
    terminalSessionId: "agy-native",
    tmuxPaneId: "%257",
    status: "running",
    activeCommand: "agy",
    terminalState: { state: "agent_starting", agent: "agy" },
  };
  const session = {
    id: "agy-native",
    projectId: "fixture",
    status: "running",
    activeCommand: "agy",
    terminalState: { state: "agent_starting", agent: "agy" },
    completionRevision: 0,
  };
  const manager = {
    feishuNotifications: { beginTurn: async () => { feishuTurns += 1; } },
    getSession: (id) => (id === session.id ? session : undefined),
    getPanel: (id) => (id === panel.id ? panel : undefined),
    getPanelWorkspace: (id) => (id === session.id ? { activePanelId: panel.id } : undefined),
    listPanels: (id) => (id === session.id ? [panel] : []),
    hasPanelAgentOperationGeneration: () => false,
    getPanelAgentOperationGeneration: () => null,
    getRecentAgentActivity: () => null,
    upsertPanel: async (nextPanel) => Object.assign(panel, nextPanel),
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
  const state = {
    getCurrent: () => session.terminalState,
    setAggregatedPanelAgentHookState: (_id, nextState) => {
      session.terminalState = nextState;
      return nextState;
    },
  };
  const app = express();
  app.use(express.json());
  app.use("/state", createInternalTerminalAgentHookRouter({
    terminalSessionManager: manager,
    terminalStateService: state,
    hookToken: "fixture-token",
  }));
  app.use("/completion", createInternalTerminalCompletionRouter({
    terminalSessionManager: manager,
    completionEventService: {
      record: async (payload) => {
        completions += 1;
        return { id: `comp-${completions}`, terminalSessionId: session.id, kind: "completion", payload };
      },
    },
    hookToken: "fixture-token",
  }));
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  let clock = 2000;
  const context = (conversationId, event, extra = {}) => ({
    version: 1,
    instanceId: "60026:1000",
    startedAt: 1000,
    observedAt: ++clock,
    eventId: `agy-${clock}`,
    conversationId,
    event,
    ...extra,
  });
  const postState = async (hookEvent, agy, extra = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/state`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-runweave-hook-token": "fixture-token" },
      body: JSON.stringify({
        terminalSessionId: session.id,
        panelId: panel.id,
        tmuxPaneId: panel.tmuxPaneId,
        agent: "agy",
        commandName: "agy",
        hookEvent,
        agy,
        threadId: agy.conversationId,
        ...extra,
      }),
    });
    assert.equal(response.status, 202);
    return response.json();
  };
  const postCompletion = async (agy) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/completion`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-runweave-hook-token": "fixture-token" },
      body: JSON.stringify({
        terminalSessionId: session.id,
        panelId: panel.id,
        tmuxPaneId: panel.tmuxPaneId,
        source: "agy",
        commandName: "agy",
        completionReason: "hook_stop",
        rawHookEvent: "Stop",
        threadId: agy.conversationId,
        agy,
      }),
    });
    assert.equal(response.status, 202);
    return response.json();
  };

  try {
    assert.equal((await postState("Stop", context(c1, "stop"))).disposition, "ignored");
    assert.equal((await postState("SessionStart", context(c1, "sessionstart"))).disposition, "recorded");
    assert.equal(resolveConversationTarget(manager, session.id, panel.id).target?.threadId, c1);
    assert.equal(panel.terminalState.state, "agent_idle");

    assert.equal((await postState("UserPromptSubmit", context(c1, "preinvocation"))).disposition, "recorded");
    assert.equal((await postState("UserPromptSubmit", context(c1, "preinvocation"))).disposition, "recorded");
    assert.equal(feishuTurns, 1, "tool-continuation PreInvocation on same conversation must not start a duplicate turn");
    assert.equal(panel.terminalState.state, "agent_running");

    for (const childId of [subagent, workflowChild]) {
      assert.equal((await postState("SessionStart", context(childId, "sessionstart"))).disposition, "ignored");
      assert.equal((await postState("UserPromptSubmit", context(childId, "preinvocation"))).disposition, "ignored");
      assert.equal((await postState("Stop", context(childId, "stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true }))).disposition, "ignored");
      assert.equal((await postCompletion(context(childId, "stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true }))).reason, "agy_subagent_or_stale");
    }
    assert.equal(resolveConversationTarget(manager, session.id, panel.id).target?.threadId, c1);
    assert.equal(panel.terminalState.state, "agent_running");

    // Regression (b5895260): /clear starts a new root conversation in the same agy process
    // while c1 was left in PreInvocation (no Stop hook emitted before /clear).
    assert.equal((await postState("SessionStart", context(c2, "sessionstart"))).disposition, "recorded");
    assert.equal(resolveConversationTarget(manager, session.id, panel.id).target?.threadId, c2);
    assert.equal(panel.terminalState.state, "agent_idle");

    assert.equal((await postState("UserPromptSubmit", context(c2, "preinvocation"))).disposition, "recorded");
    assert.equal(feishuTurns, 2, "new conversation after /clear must begin a fresh turn");
    assert.equal(panel.terminalState.state, "agent_running");

    const delayedC1Stop = context(c1, "stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal((await postState("Stop", delayedC1Stop)).disposition, "ignored");
    assert.equal((await postCompletion(delayedC1Stop)).reason, "agy_subagent_or_stale");
    assert.equal(panel.terminalState.state, "agent_running");
    assert.equal(resolveConversationTarget(manager, session.id, panel.id).target?.threadId, c2);

    const c2Stop = context(c2, "stop", { terminationReason: "NO_TOOL_CALL", fullyIdle: true });
    assert.equal((await postState("Stop", c2Stop)).disposition, "recorded");
    assert.equal((await postCompletion(c2Stop)).ignored, undefined);
    assert.equal(completions, 1);
    assert.equal(panel.terminalState.state, "agent_idle");
    assert.equal(resolveConversationTarget(manager, session.id, panel.id).target?.threadId, c2);

    // Resuming an existing root conversation inside the same agy process emits PreInvocation without SessionStart.
    assert.equal((await postState("UserPromptSubmit", context(c3, "preinvocation"))).disposition, "recorded");
    assert.equal(feishuTurns, 3, "resumed root conversation must begin a fresh turn");
    assert.equal(panel.terminalState.state, "agent_running");
    assert.equal(resolveConversationTarget(manager, session.id, panel.id).target?.threadId, c3);

    console.log("AGY HTTP lifecycle: subagent/workflow isolation, unstopped /clear switch, /resume switch, and delayed-Stop guard passed");
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
}
