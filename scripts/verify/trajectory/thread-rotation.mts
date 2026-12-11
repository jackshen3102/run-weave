import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { Express } from "express";
import type { ActivityEventInput, ActivityFactDto } from "@runweave/shared/activity";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import type { TrajectorySpan, TrajectoryTree } from "@runweave/shared/trajectory";
import { ActivityEventFactory } from "../../../backend/src/activity/recording/event-factory";
import { shutdownCodexSingletonRpcClientIfActive } from "../../../backend/src/agent-providers/providers/codex/control-rpc";
import { handleAgentLifecycleEvent } from "../../../backend/src/app-server/handlers/agent-lifecycle";
import { createInternalTerminalAgentHookRouter } from "../../../backend/src/routes/terminal/state";
import { syncAgentThreadMetadata } from "../../../backend/src/terminal/application/agent-hook-thread-metadata";
import { TerminalSessionManager } from "../../../backend/src/terminal/manager/manager";
import { TerminalEventService } from "../../../backend/src/terminal/state/terminal-event-service";
import { TerminalStateService } from "../../../backend/src/terminal/state/terminal-state-service";
import { TerminalStateStore } from "../../../backend/src/terminal/state/terminal-state-store";
import { LowDbTerminalSessionStore } from "../../../backend/src/terminal/store/lowdb-store";
import {
  buildTrajectoryDigest,
  deriveTerminalBrowserGroupId,
  TrajectoryService,
} from "../../../backend/src/trajectory";
import { resolveBrowserAttributionForEvent } from "../../../backend/src/trajectory/browser-attribution";

const requireFromBackend = createRequire(
  new URL("../../../backend/package.json", import.meta.url),
);
const express = requireFromBackend("express") as typeof import("express");

async function listenExpress(app: Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeFact(params: {
  eventId: string;
  occurredAt: string;
  terminalSessionId: string;
  threadId?: string;
  correlationId?: string;
  browserGroupId?: string;
  eventName?: ActivityFactDto["eventName"];
  status?: "succeeded" | "failed";
  toolName?: string;
}): ActivityFactDto {
  return {
    activityOffset: 1,
    eventId: params.eventId,
    eventName: params.eventName ?? "agent.tool.completed",
    schemaVersion: 1,
    occurredAt: params.occurredAt,
    ingestedAt: params.occurredAt,
    producer: {
      name: "runweave-backend",
      version: "1",
      instanceId: "verify",
      bootId: "boot-verify",
      sequence: 1,
    },
    actor: { type: "agent", agent: "codex" },
    runtime: { channel: "dev", surface: "backend" },
    scope: {
      terminalSessionId: params.terminalSessionId,
      ...(params.threadId ? { threadId: params.threadId } : {}),
      ...(params.browserGroupId ? { browserGroupId: params.browserGroupId } : {}),
    },
    ...(params.correlationId ? { correlationId: params.correlationId } : {}),
    result: { status: params.status ?? "succeeded" },
    payload: {
      ...(params.toolName ? { toolName: params.toolName } : { toolName: "Bash" }),
      ...(params.browserGroupId ? { url: "https://example.test/page" } : {}),
    },
    privacyClassification: "metadata",
    retentionClass: "fact_30d",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    contentDescriptors: [],
    externalRefDescriptors: [],
  };
}

async function main() {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "runweave-traj-thread-rot-"));
  const storePath = path.join(tempDir, "terminal-sessions.json");
  let closeServer: (() => Promise<void>) | null = null;
  let manager: TerminalSessionManager | null = null;
  let reloadedManager: TerminalSessionManager | null = null;

  try {
    const store = new LowDbTerminalSessionStore(storePath);
    await store.initialize();
    manager = new TerminalSessionManager(store);
    await manager.initialize();
    const project = await manager.createProject("Thread Rotation Test", tempDir);

    // 1. Fresh terminal: first thread claims initial trajectory without rotating.
    const root = await manager.createSession({
      projectId: project.id,
      command: "codex",
      args: [],
      cwd: tempDir,
    });
    const traj1 = root.trajectoryId!;
    assert.ok(traj1.startsWith("traj_"), "initial trajectoryId must be generated");

    await syncAgentThreadMetadata({
      terminalSessionManager: manager,
      session: root,
      panel: null,
      provider: "codex",
      hookEvent: "UserPromptSubmit",
      threadId: "thread-A",
    });
    assert.equal(root.trajectoryId, traj1, "first thread must claim initial trajectoryId");
    assert.equal(root.trajectoryThreadId, "thread-A");
    assert.equal(root.trajectoryHistoryByThread?.["thread-A"], traj1);

    // 2. Derived child terminal inherits traj1 and keeps parentTrajectorySpanId on its first thread.
    const childSpanId = `span_${crypto.randomUUID()}`;
    const child = await manager.createSession({
      projectId: project.id,
      command: "codex",
      args: [],
      cwd: tempDir,
      trajectoryId: traj1,
      parentTrajectorySpanId: childSpanId,
      source: {
        type: "terminal",
        terminalSessionId: root.id,
        relation: "task",
      },
    });
    await syncAgentThreadMetadata({
      terminalSessionManager: manager,
      session: child,
      panel: null,
      provider: "codex",
      hookEvent: "SessionStart",
      threadId: "thread-child-1",
    });
    assert.equal(child.trajectoryId, traj1, "child first thread must keep inherited trajectoryId");
    assert.equal(child.parentTrajectorySpanId, childSpanId, "child first thread must keep parent span");

    // 3. Clear conversation then switch to a brand-new thread-B on reused root -> rotates to traj2.
    const t0 = root.createdAt.getTime();
    const tRotate = t0 + 60_000;
    const browserGroupId = deriveTerminalBrowserGroupId(root.id);
    // Attribute a browser event before rotation -> must resolve to traj1.
    const brBefore = resolveBrowserAttributionForEvent(
      manager,
      { browserGroupId },
      t0 + 5_000,
    );
    assert.equal(brBefore?.trajectoryId, traj1);

    await manager.clearSessionConversation(root.id);
    assert.equal(
      root.trajectoryThreadId,
      "thread-A",
      "clearSessionConversation must retain trajectoryThreadId so next thread rotates",
    );

    const rotRes = await manager.syncSessionThreadTrajectory(root.id, "thread-B", {
      at: new Date(tRotate),
    });
    assert.ok(rotRes && rotRes.rotated && !rotRes.restored, "new thread-B must rotate trajectory");
    const traj2 = rotRes.trajectoryId;
    assert.notEqual(traj2, traj1, "rotated trajectoryId must differ from traj1");
    assert.equal(root.trajectoryId, traj2);
    assert.equal(root.trajectoryThreadId, "thread-B");
    assert.equal(root.trajectoryHistoryByThread?.["thread-A"], traj1);
    assert.equal(root.trajectoryHistoryByThread?.["thread-B"], traj2);

    // Browser attribution across the rotation boundary (both by browserGroupId and direct terminalSessionId).
    const brHistByGroup = resolveBrowserAttributionForEvent(
      manager,
      { browserGroupId },
      t0 + 10_000,
    );
    assert.equal(brHistByGroup?.trajectoryId, traj1, "pre-rotation browser event must stay on traj1");
    const brHistDirect = resolveBrowserAttributionForEvent(
      manager,
      { terminalSessionId: root.id, browserGroupId },
      t0 + 10_000,
    );
    assert.equal(brHistDirect?.trajectoryId, traj1, "delayed direct-terminal browser event must stay on traj1");
    const brPost = resolveBrowserAttributionForEvent(
      manager,
      { browserGroupId },
      tRotate + 5_000,
    );
    assert.equal(brPost?.trajectoryId, traj2, "post-rotation browser event must attribute to traj2");

    // 4. Stale RUNWEAVE_TRAJECTORY_ID sent via HTTP hook must be overridden by session's authoritative trajectory.
    const recordedEvents: ActivityEventInput[] = [];
    const eventFactory = new ActivityEventFactory({
      producerName: "runweave-backend",
      producerVersion: "1",
      producerInstanceId: "verify-rot",
      producerBootId: "boot-rot",
      runtimeChannel: "dev",
      runtimeSurface: "backend",
    });
    const fakeRecorder = {
      record: (event: ActivityEventInput) => {
        recordedEvents.push(event);
      },
    } as unknown as import("../../../backend/src/activity/recording/recorder").ActivityRecorder;

    const terminalStateStore = new TerminalStateStore();
    const terminalEvents = new TerminalEventService();
    const terminalStateService = new TerminalStateService(
      terminalStateStore,
      terminalEvents,
    );
    const hookToken = "verify-hook-token";
    const app = express();
    app.use(express.json());
    app.use(
      "/api/terminal-state",
      createInternalTerminalAgentHookRouter({
        terminalSessionManager: manager,
        terminalStateService,
        hookToken,
        activity: { recorder: fakeRecorder, eventFactory },
      }),
    );
    const srv = await listenExpress(app);
    closeServer = srv.close;

    const hookResp = await fetch(`${srv.baseUrl}/api/terminal-state`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-runweave-hook-token": hookToken,
      },
      body: JSON.stringify({
        terminalSessionId: root.id,
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        threadId: "thread-B",
        query: "continue on thread B",
        // Stale env value from before rotation:
        trajectoryId: traj1,
      }),
    });
    assert.equal(hookResp.status, 202);
    const hookEvent = recordedEvents.at(-1);
    assert.equal(
      hookEvent?.correlationId,
      traj2,
      "HTTP hook must use rotated traj2 instead of stale env traj1",
    );

    // Delayed Stop for thread-A must NOT rotate session away from thread-B, and still maps to traj1.
    const delayedStopResp = await fetch(`${srv.baseUrl}/api/terminal-state`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-runweave-hook-token": hookToken,
      },
      body: JSON.stringify({
        terminalSessionId: root.id,
        agent: "codex",
        hookEvent: "Stop",
        threadId: "thread-A",
        trajectoryId: traj2,
      }),
    });
    assert.equal(delayedStopResp.status, 202);
    assert.equal(root.trajectoryId, traj2, "delayed Stop for thread-A must not hijack session trajectory");
    const stopFact = recordedEvents.find(
      (ev) => ev.scope.threadId === "thread-A" && ev.eventName === "agent.response.observed",
    );
    if (stopFact) {
      assert.equal(stopFact.correlationId, traj1, "delayed Stop fact for thread-A must map to traj1");
    }

    // 5. After /clear (clearing active/last thread while keeping trajectoryThreadId="thread-B"),
    //    App-server lifecycle handler for brand-new thread-C rotates BEFORE recording agent.lifecycle.observed.
    await manager.clearSessionConversation(root.id);
    await handleAgentLifecycleEvent(
      {
        id: "evt-lifecycle-c",
        type: "agent.lifecycle",
        createdAt: new Date(tRotate + 15_000).toISOString(),
        scope: { terminalSessionId: root.id },
        payload: {
          source: "codex",
          threadId: "thread-C",
          observedStatus: "running",
          observedLifecycle: "rollout:task_started",
        },
      } as unknown as import("@runweave/shared/app-server-events").AppServerEventEnvelope,
      {
        terminalSessionManager: manager,
        terminalStateService,
        activity: { recorder: fakeRecorder, eventFactory },
      },
    );
    const traj3 = root.trajectoryId!;
    assert.notEqual(traj3, traj2, "app-server lifecycle for brand-new thread-C must rotate");
    assert.notEqual(traj3, traj1);
    const lifecycleEvent = recordedEvents.find(
      (ev) => ev.eventName === "agent.lifecycle.observed" && ev.scope.threadId === "thread-C",
    );
    assert.equal(
      lifecycleEvent?.correlationId,
      traj3,
      "agent.lifecycle.observed must carry the post-rotation traj3",
    );

    // 6. /resume back to thread-A restores traj1, even across persistence reload!
    const reloadedStore = new LowDbTerminalSessionStore(storePath);
    await reloadedStore.initialize();
    reloadedManager = new TerminalSessionManager(reloadedStore);
    await reloadedManager.initialize();
    const reloadedRoot = reloadedManager.getSession(root.id);
    assert.ok(reloadedRoot, "reloaded session must exist");
    assert.equal(reloadedRoot.trajectoryId, traj3);
    assert.equal(reloadedRoot.trajectoryThreadId, "thread-C");
    assert.equal(reloadedRoot.trajectoryHistoryByThread?.["thread-A"], traj1);
    assert.equal(reloadedRoot.trajectoryHistoryByThread?.["thread-B"], traj2);
    assert.equal(reloadedRoot.trajectoryHistoryByThread?.["thread-C"], traj3);

    const resumeRes = await reloadedManager.syncSessionThreadTrajectory(
      root.id,
      "thread-A",
      { at: new Date(tRotate + 30_000) },
    );
    assert.ok(resumeRes && !resumeRes.rotated && resumeRes.restored);
    assert.equal(resumeRes.trajectoryId, traj1, "/resume to thread-A must restore traj1");

    // 7. In-place context handoff preserves current trajectory for the next newly-created thread.
    await reloadedManager.preserveTrajectoryForNextThread(root.id);
    const handoffRes = await reloadedManager.syncSessionThreadTrajectory(
      root.id,
      "thread-in-place-handoff",
      { at: new Date(tRotate + 35_000) },
    );
    assert.ok(handoffRes && !handoffRes.rotated && !handoffRes.restored);
    assert.equal(
      handoffRes.trajectoryId,
      traj1,
      "in-place handoff must inherit current traj1 on next new thread",
    );
    assert.equal(
      reloadedRoot.trajectoryHistoryByThread?.["thread-in-place-handoff"],
      traj1,
    );

    // 8. Pre-upgrade legacy terminal: reload from legacy LowDB (lastThreadId="legacy-A", no
    //    trajectoryThreadId / trajectoryHistoryByThread), call clearConversation (/clear or /new),
    //    reload again to verify persistence, then submit "legacy-B" via HTTP -> must rotate and keep "legacy-A".
    const legacyStorePath = path.join(tempDir, "legacy-sessions.json");
    const legacyStore = new LowDbTerminalSessionStore(legacyStorePath);
    await legacyStore.initialize();
    const legacyManager = new TerminalSessionManager(legacyStore);
    await legacyManager.initialize();
    const legacyProject = await legacyManager.createProject("Legacy Project", tempDir);
    const legacySession = await legacyManager.createSession({
      projectId: legacyProject.id,
      command: "codex",
      args: [],
      cwd: tempDir,
    });
    const legacyTraj = legacySession.trajectoryId!;
    await legacyManager.updateSessionLastThread(
      legacySession.id,
      "legacy-A",
      "idle",
      new Date(),
      "codex",
    );
    await legacyManager.dispose();

    // Re-open with a fresh manager, clear conversation BEFORE sending legacy-B, then reload again!
    const upgradedStore1 = new LowDbTerminalSessionStore(legacyStorePath);
    await upgradedStore1.initialize();
    const upgradedManager1 = new TerminalSessionManager(upgradedStore1);
    await upgradedManager1.initialize();
    const clearedLegacy = await upgradedManager1.clearConversation(legacySession.id);
    assert.equal(clearedLegacy, true, "clearConversation must clear legacy-A");
    await upgradedManager1.dispose();

    const upgradedStore2 = new LowDbTerminalSessionStore(legacyStorePath);
    await upgradedStore2.initialize();
    const upgradedManager2 = new TerminalSessionManager(upgradedStore2);
    await upgradedManager2.initialize();
    const upgradedSession = upgradedManager2.getSession(legacySession.id);
    assert.ok(upgradedSession, "reloaded legacy session must exist after clear");
    assert.equal(upgradedSession.lastThreadId, undefined);
    assert.equal(upgradedSession.trajectoryThreadId, "legacy-A");
    const upgradedRot = await upgradedManager2.syncSessionThreadTrajectory(
      legacySession.id,
      "legacy-B",
    );
    assert.ok(upgradedRot?.rotated, "legacy terminal cleared before first new thread must rotate");
    assert.notEqual(upgradedRot?.trajectoryId, legacyTraj);
    assert.equal(
      upgradedSession.trajectoryHistoryByThread?.["legacy-A"],
      legacyTraj,
      "legacy-A must remain mapped to legacyTraj after clear + reload + legacy-B",
    );
    assert.equal(
      upgradedSession.trajectoryHistoryByThread?.["legacy-B"],
      upgradedRot?.trajectoryId,
    );
    await upgradedManager2.dispose();

    // 8b. Split terminal with an extra plain zsh shell panel: main panel switching thread A -> B must still rotate!
    const splitSession = await manager.createSession({
      projectId: project.id,
      command: "/bin/zsh",
      args: [],
      cwd: tempDir,
    });
    const splitMainPanel = {
      id: "panel-split-main",
      terminalSessionId: splitSession.id,
      alias: "main",
      role: "main",
      cwd: tempDir,
      activeCommand: "codex",
      status: "running" as const,
      createdAt: new Date(),
      lastActivityAt: new Date(),
      runtimeKind: "tmux" as const,
      tmuxPaneId: "%10",
    };
    const splitShellPanel = {
      id: "panel-split-zsh",
      terminalSessionId: splitSession.id,
      alias: "shell",
      role: null,
      cwd: tempDir,
      activeCommand: null,
      status: "running" as const,
      createdAt: new Date(),
      lastActivityAt: new Date(),
      runtimeKind: "tmux" as const,
      tmuxPaneId: "%11",
    };
    await manager.upsertPanel(splitMainPanel);
    await manager.upsertPanelWorkspace({
      terminalSessionId: splitSession.id,
      activePanelId: splitMainPanel.id,
      panelIds: [splitMainPanel.id],
      renderMode: "tmux-native",
    });
    const splitRespA = await fetch(`${srv.baseUrl}/api/terminal-state`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-runweave-hook-token": hookToken },
      body: JSON.stringify({
        terminalSessionId: splitSession.id,
        panelId: splitMainPanel.id,
        tmuxPaneId: splitMainPanel.tmuxPaneId,
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        threadId: "split-thread-A",
        query: "first task on main pane",
      }),
    });
    assert.equal(splitRespA.status, 202);
    const splitTrajA = splitSession.trajectoryId!;
    // Add second plain zsh panel (no agent thread)
    await manager.upsertPanel(splitShellPanel);
    await manager.upsertPanelWorkspace({
      terminalSessionId: splitSession.id,
      activePanelId: splitShellPanel.id,
      panelIds: [splitMainPanel.id, splitShellPanel.id],
      renderMode: "tmux-native",
    });
    const splitRespB = await fetch(`${srv.baseUrl}/api/terminal-state`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-runweave-hook-token": hookToken },
      body: JSON.stringify({
        terminalSessionId: splitSession.id,
        panelId: splitMainPanel.id,
        tmuxPaneId: splitMainPanel.tmuxPaneId,
        agent: "codex",
        hookEvent: "UserPromptSubmit",
        threadId: "split-thread-B",
        query: "second task on main pane with shell split open",
        trajectoryId: splitTrajA,
      }),
    });
    assert.equal(splitRespB.status, 202);
    const splitTrajB = splitSession.trajectoryId!;
    assert.notEqual(
      splitTrajB,
      splitTrajA,
      "main panel switching thread A -> B with an open shell split panel must rotate trajectory",
    );
    assert.equal(splitSession.trajectoryThreadId, "split-thread-B");
    assert.equal(splitSession.trajectoryHistoryByThread?.["split-thread-A"], splitTrajA);
    assert.equal(splitSession.trajectoryHistoryByThread?.["split-thread-B"], splitTrajB);
    const splitEventB = recordedEvents.find(
      (ev) => ev.scope.threadId === "split-thread-B" && ev.eventName === "user.query.submit_requested",
    );
    assert.equal(splitEventB?.correlationId, splitTrajB);

    // 9. Multi-trajectory isolation in TrajectoryService (current traj2 vs historical traj1 vs child of traj1).
    await manager.syncSessionThreadTrajectory(root.id, "thread-B", {
      at: new Date(tRotate + 40_000),
    });
    root.trajectoryStartedAt = new Date(tRotate);
    const child2 = await manager.createSession({
      projectId: project.id,
      command: "codex",
      args: [],
      cwd: tempDir,
      trajectoryId: traj2,
      parentTrajectorySpanId: `span_${crypto.randomUUID()}`,
      source: {
        type: "terminal",
        terminalSessionId: root.id,
        relation: "task",
      },
    });

    const t1Iso = new Date(t0 + 5_000).toISOString();
    const t2Iso = new Date(tRotate + 5_000).toISOString();
    const allFacts: ActivityFactDto[] = [
      makeFact({ eventId: "evt-t1-a", occurredAt: t1Iso, terminalSessionId: root.id, threadId: "thread-A", correlationId: traj1, toolName: "old_tool" }),
      makeFact({ eventId: "evt-t2-b", occurredAt: t2Iso, terminalSessionId: root.id, threadId: "thread-B", correlationId: traj2, toolName: "new_tool" }),
      // Untagged tool fact carrying foreign thread-B (simulating /activity/hook-events/batch without correlationId):
      makeFact({ eventId: "evt-untagged-b", occurredAt: t2Iso, terminalSessionId: root.id, threadId: "thread-B", toolName: "foreign_untagged_tool" }),
      // Untagged tool fact carrying an unknown foreign thread on the rotated terminal:
      makeFact({ eventId: "evt-untagged-unknown", occurredAt: t2Iso, terminalSessionId: root.id, threadId: "thread-unknown-foreign", toolName: "unknown_foreign_tool" }),
    ];
    const tasks: TerminalTask[] = [
      { taskId: "task-t1", projectId: project.id, cwd: tempDir, goal: "Task 1", sourceTerminalSessionId: root.id, trajectoryId: traj1, terminalSessionId: child.id, panelId: null, provider: "codex", threadId: "thread-child-1", launchOperationId: null, phase: "ready", control: "supervisor", controlReason: "created", revision: 1, createdAt: t1Iso, updatedAt: t1Iso, dispatches: [], reviews: [] },
      { taskId: "task-t2", projectId: project.id, cwd: tempDir, goal: "Task 2", sourceTerminalSessionId: root.id, trajectoryId: traj2, terminalSessionId: child2.id, panelId: null, provider: "codex", threadId: "thread-child-2", launchOperationId: null, phase: "ready", control: "supervisor", controlReason: "created", revision: 1, createdAt: t2Iso, updatedAt: t2Iso, dispatches: [], reviews: [] },
    ];
    const reviews = [
      {
        sourceTerminalId: root.id,
        trajectoryId: traj1,
        run: {
          kind: "code" as const, reviewId: "rev-t1", caseId: "c1", caseStatus: "passed" as const, round: 1,
          requestId: "rq1", projectId: project.id, phase: "completed" as const, createdAt: t1Iso, updatedAt: t1Iso,
          reviewerTerminalId: null, reviewerPanelId: null, reviewerProvider: "agy" as const, reportId: null,
          stale: false, delivery: "written" as const, error: null, deliveryError: null, summary: "Old review", findingCount: 0,
        } satisfies CodeReviewRun,
      },
      {
        sourceTerminalId: root.id,
        trajectoryId: traj2,
        run: {
          kind: "code" as const, reviewId: "rev-t2", caseId: "c2", caseStatus: "open" as const, round: 1,
          requestId: "rq2", projectId: project.id, phase: "completed" as const, createdAt: t2Iso, updatedAt: t2Iso,
          reviewerTerminalId: null, reviewerPanelId: null, reviewerProvider: "agy" as const, reportId: null,
          stale: false, delivery: "written" as const, error: null, deliveryError: null, summary: "New review", findingCount: 1,
        } satisfies CodeReviewRun,
      },
    ];
    const watches: TaskWatch[] = [
      { watchId: "watch-t1", target: { terminalSessionId: root.id, panelId: "default", threadId: "thread-A" }, taskStartMessageId: "m1", goal: "Old watch", status: "completed", enabled: false, enabledAt: t1Iso, createdAt: t1Iso, updatedAt: t1Iso, revision: 1, contextRevision: 1, continuationCount: 0, maxContinuations: 3, plans: [] } as unknown as TaskWatch,
      { watchId: "watch-t2", target: { terminalSessionId: root.id, panelId: "default", threadId: "thread-B" }, taskStartMessageId: "m2", goal: "New watch", status: "watching", enabled: true, enabledAt: t2Iso, createdAt: t2Iso, updatedAt: t2Iso, revision: 1, contextRevision: 1, continuationCount: 0, maxContinuations: 3, plans: [] } as unknown as TaskWatch,
    ];
    const lookups = [
      { repositoryId: "repo-1", namespace: "default", query: "old", at: t1Iso, matches: [{ id: "exp-old", revision: "r1" }], excluded: [], terminalSessionId: root.id, threadId: "thread-A", trajectoryId: traj1 },
      { repositoryId: "repo-1", namespace: "default", query: "new", at: t2Iso, matches: [{ id: "exp-new", revision: "r1" }], excluded: [], terminalSessionId: root.id, threadId: "thread-B", trajectoryId: traj2 },
    ];

    const trajService = new TrajectoryService({
      terminalSessionManager: manager,
      activityQueryService: {
        facts: async (q) => ({
          facts: allFacts.filter((f) => {
            if (q.correlationId && f.correlationId !== q.correlationId) return false;
            if (q.terminalSessionId && f.scope.terminalSessionId !== q.terminalSessionId) return false;
            if (q.from && f.occurredAt < q.from) return false;
            return true;
          }),
          asOfActivityOffset: 2,
        }),
      },
      terminalTaskService: { list: () => tasks },
      codeReviewService: { listRunsSnapshot: () => reviews },
      taskSupervisionService: { listWatchesSnapshot: () => watches },
      experienceService: { listLookups: async () => lookups },
    });

    const tree2 = await trajService.getTreeByTerminal(root.id);
    assert.ok(tree2, "active trajectory tree2 must resolve");
    assert.equal(tree2.trajectoryId, traj2);
    assert.equal(tree2.rootTerminalSessionId, root.id);
    assert.ok(
      tree2.createdAt >= new Date(tRotate - 60_000).toISOString(),
      `rotated tree2 createdAt (${tree2.createdAt}) must anchor at rotation time, not terminal createdAt`,
    );
    assert.deepEqual(
      tree2.spans.filter((s) => s.kind === "subtask").map((s) => s.details?.taskId),
      ["task-t2"],
    );
    assert.deepEqual(
      tree2.spans.filter((s) => s.kind === "code_review").map((s) => s.details?.reviewId),
      ["rev-t2"],
    );
    assert.deepEqual(
      tree2.spans.filter((s) => s.kind === "supervision").map((s) => s.pointer.locator),
      ["supervision://watch-t2"],
    );
    assert.deepEqual(
      tree2.spans.filter((s) => s.kind === "experience_inject").flatMap((s) => s.details?.experienceIds ?? []),
      ["exp-new"],
    );
    assert.ok(
      tree2.spans.some((s) => s.pointer.locator.includes("evt-untagged-b")),
      "untagged thread-B fact must be included in traj2",
    );
    assert.ok(
      tree2.spans.every((s) => !s.pointer.locator.includes("evt-t1-a")),
      "traj1 activity fact must not leak into traj2",
    );
    assert.ok(
      tree2.spans.every((s) => !s.pointer.locator.includes("evt-untagged-unknown")),
      "untagged unknown-thread fact on rotated terminal must not leak into traj2",
    );

    // Query historical traj1 by ID AND by child terminal of traj1 after root rotated to traj2!
    for (const histTree of [
      await trajService.getTreeById(traj1),
      await trajService.getTreeByTerminal(child.id),
    ]) {
      assert.ok(histTree, "historical traj1 tree must still resolve");
      assert.equal(histTree.trajectoryId, traj1);
      assert.equal(histTree.rootTerminalSessionId, root.id);
      assert.deepEqual(
        histTree.spans.filter((s) => s.kind === "subtask").map((s) => s.details?.taskId),
        ["task-t1"],
      );
      assert.deepEqual(
        histTree.spans.filter((s) => s.kind === "code_review").map((s) => s.details?.reviewId),
        ["rev-t1"],
      );
      assert.deepEqual(
        histTree.spans.filter((s) => s.kind === "supervision").map((s) => s.pointer.locator),
        ["supervision://watch-t1"],
      );
      assert.deepEqual(
        histTree.spans.filter((s) => s.kind === "experience_inject").flatMap((s) => s.details?.experienceIds ?? []),
        ["exp-old"],
      );
      assert.ok(
        histTree.spans.every((s) => !s.pointer.locator.includes("evt-t2-b")),
        "traj2 activity fact must not leak into historical traj1",
      );
      assert.ok(
        histTree.spans.every((s) => !s.pointer.locator.includes("evt-untagged-b")),
        "untagged thread-B fact must NOT leak into historical traj1",
      );
      assert.ok(
        histTree.spans.every((s) => !s.pointer.locator.includes("evt-untagged-unknown")),
        "untagged foreign-thread fact must NOT leak into historical traj1",
      );
    }

    // 10. Digest 4 KiB budget preserves recentFailures even when 6 verbose historical reviews overflow budget.
    const verboseSummary = "历史审查发现了多处边界问题并附带完整复测说明与回归核验记录".repeat(4);
    const heavyReviewSpans: TrajectorySpan[] = [
      {
        spanId: "span_term_root",
        trajectoryId: "traj_digest_budget",
        kind: "root_terminal",
        label: "root",
        terminalSessionId: "term-root",
        startedAt: t1Iso,
        status: "running",
        pointer: { authority: "activity", locator: "terminal://term-root" },
      },
      ...Array.from({ length: 6 }, (_, idx): TrajectorySpan => ({
        spanId: `span_rev_${idx}`,
        parentSpanId: "span_term_root",
        trajectoryId: "traj_digest_budget",
        kind: "code_review",
        label: `Review round ${idx + 1}`,
        terminalSessionId: `term-rev-${idx}`,
        startedAt: new Date(t0 + (idx + 1) * 1000).toISOString(),
        endedAt: new Date(t0 + (idx + 1) * 1000 + 500).toISOString(),
        status: idx === 5 ? "blocked" : "succeeded",
        metrics: { round: idx + 1 },
        details: {
          reviewId: `rev-${idx + 1}`,
          reviewKind: "code",
          findingCount: idx === 5 ? 2 : 0,
          summary: `${verboseSummary} #${idx + 1}`,
          ...(idx === 5 ? { blocker: "Must fix failing migration before merge" } : {}),
        },
        pointer: { authority: "code_review", locator: `review://rev-${idx + 1}` },
      })),
      ...Array.from({ length: 4 }, (_, idx): TrajectorySpan => ({
        spanId: `span_fail_${idx}`,
        parentSpanId: "span_term_root",
        trajectoryId: "traj_digest_budget",
        kind: "tool_exec",
        label: `pnpm verify step ${idx + 1}`,
        terminalSessionId: "term-root",
        startedAt: new Date(t0 + 20_000 + idx * 1000).toISOString(),
        endedAt: new Date(t0 + 20_500 + idx * 1000).toISOString(),
        status: "failed",
        code: `exit_code:${idx + 1}`,
        details: { command: `pnpm verify --step=${idx + 1}`, exitCode: idx + 1 },
        pointer: { authority: "activity", locator: `activity://event/fail-${idx}` },
      })),
      {
        spanId: "span_exp_latest",
        parentSpanId: "span_term_root",
        trajectoryId: "traj_digest_budget",
        kind: "experience_inject",
        label: "Injected 1 experience(s)",
        terminalSessionId: "term-root",
        startedAt: new Date(t0 + 25_000).toISOString(),
        endedAt: new Date(t0 + 25_000).toISOString(),
        status: "succeeded",
        details: { experienceIds: ["exp-keep-me"] },
        pointer: { authority: "experience", locator: "experience://repo/exp-keep-me" },
      },
    ];
    const digestTree: TrajectoryTree = {
      schemaVersion: 1,
      trajectoryId: "traj_digest_budget",
      rootTerminalSessionId: "term-root",
      createdAt: t1Iso,
      updatedAt: new Date(t0 + 30_000).toISOString(),
      spans: heavyReviewSpans,
      sourceStatus: {
        activity: "available",
        tasks: "available",
        reviews: "available",
        supervision: "available",
        experience: "available",
      },
    };
    const digest = buildTrajectoryDigest(digestTree, { maxBytes: 4096 });
    assert.ok(digest.byteLength <= 4096, `digest exceeded 4096 B: ${digest.byteLength}`);
    assert.ok(
      digest.recentFailures.length >= 2,
      `digest must retain at least 2 recent failures under verbose reviews (got ${digest.recentFailures.length})`,
    );
    assert.equal(digest.recentFailures.at(-1)?.code, "exit_code:4");
    assert.ok(digest.injectedExperiences.includes("exp-keep-me"));
    assert.ok(digest.reviews.some((r) => r.reviewId === "rev-6" && r.blocker?.includes("migration")));

    console.log(
      `Trajectory Thread Rotation & Isolation Verification PASS (digest=${digest.byteLength} B, retainedFailures=${digest.recentFailures.length}, retainedReviews=${digest.reviews.length})`,
    );
  } finally {
    if (closeServer) {
      await closeServer().catch(() => undefined);
    }
    if (reloadedManager) {
      await reloadedManager.dispose().catch(() => undefined);
    }
    if (manager) {
      await manager.dispose().catch(() => undefined);
    }
    shutdownCodexSingletonRpcClientIfActive();
    await rm(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
