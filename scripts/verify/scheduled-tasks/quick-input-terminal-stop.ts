import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ScheduledRun, ScheduledTask } from "@runweave/shared/scheduled-tasks";
import {
  QuickInputTerminalScheduledTaskProvider,
  type QuickInputTurnClassifier,
} from "../../../backend/src/scheduled-tasks/providers/quick-input-terminal";
import { terminalChildren } from "../../../backend/src/scheduled-tasks/providers/terminal-processes";
import { ScheduledTaskRuntime } from "../../../backend/src/scheduled-tasks/runtime";
import type { ScheduledTaskStore } from "../../../backend/src/scheduled-tasks/storage/store";
import {
  createTerminalSession,
  type TerminalSessionCreationOptions,
} from "../../../backend/src/terminal/application/create-session";
import { buildPaneTarget } from "../../../backend/src/terminal/application/panel-common";
import type { TerminalSessionManager } from "../../../backend/src/terminal/manager/manager";
import type { TmuxService } from "../../../backend/src/terminal/tmux/service";
import { TMUX_AGENT_PREPARE_EXIT_OPTION } from "../../../backend/src/terminal/tmux/types";
import type { AppServerHistoryGateway } from "../../../backend/src/work-history/app-server-history-gateway";

export async function verifyQuickInputTerminalStopRecovery(params: {
  store: ScheduledTaskStore;
  manager: TerminalSessionManager;
  terminalOptions: TerminalSessionCreationOptions;
  tmuxService: TmuxService;
  socketPath: string;
  root: string;
  projectId: string;
  succeedTask: ScheduledTask;
  history: AppServerHistoryGateway;
  classifier: QuickInputTurnClassifier;
  preserveProvider: QuickInputTerminalScheduledTaskProvider;
  setWaitForTakeover: () => void;
}): Promise<void> {
  const {
    store,
    manager,
    terminalOptions,
    tmuxService,
    socketPath,
    root,
    projectId,
    succeedTask,
    history,
    classifier,
    preserveProvider,
  } = params;

  // Case 7: Premature Codex CLI exit settles as failed/provider_completion_missing (NOT stopping/provider_stop_unconfirmed!)
  const failingCodexPath = path.join(root, "failing-codex.sh");
  await writeFile(
    failingCodexPath,
    `#!/bin/sh\necho "Error: account/read failed: workspace routing discovery timed out" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  await chmod(failingCodexPath, 0o755);
  const failingProvider = new QuickInputTerminalScheduledTaskProvider(
    manager,
    terminalOptions,
    path.join(root, "classification"),
    history,
    classifier,
    failingCodexPath,
    true,
  );
  const runtimeFailing = new ScheduledTaskRuntime(
    store,
    manager,
    new Map([["codex", failingProvider]]),
    true,
    { maxConcurrentRuns: 2, timeoutMs: 90_000, maxOutputBytes: 64_000 },
    undefined,
    failingProvider,
  );
  try {
    await runtimeFailing.initialize();
    runtimeFailing.start();
    const crashTask: ScheduledTask = {
      ...succeedTask,
      id: randomUUID(),
      name: "验证启动失败不卡死",
      origin: {
        ...succeedTask.origin!,
        quickInputId: randomUUID(),
        backgroundRuntime: "terminal",
      },
    };
    const crashRun = await store.createQuickInputRun(
      crashTask,
      root,
      "term-crash",
      "term-crash",
    );
    runtimeFailing.wake();
    const crashDone = await waitForRunStatus(
      store,
      crashRun.id,
      (r) => r.status === "failed",
      45_000,
    );
    assert.equal(crashDone.error?.code, "provider_completion_missing");
    assert.equal(crashDone.executionLease, null);
    assert.equal(crashDone.terminalBinding?.attachmentState, "ready");
    assert.equal(crashDone.terminalBinding?.error, undefined);
  } finally {
    await runtimeFailing.dispose();
  }

  // Case 8: Stopping a running quick-input terminal cancels cleanly and deletes ephemeral terminal
  params.setWaitForTakeover();
  const runtimeStop = new ScheduledTaskRuntime(
    store,
    manager,
    new Map([["codex", preserveProvider]]),
    true,
    { maxConcurrentRuns: 2, timeoutMs: 90_000, maxOutputBytes: 64_000 },
    undefined,
    preserveProvider,
  );
  try {
    await runtimeStop.initialize();
    runtimeStop.start();
    const existingIds = new Set(manager.listSessions().map((s) => s.id));
    const stopTask: ScheduledTask = {
      ...succeedTask,
      id: randomUUID(),
      name: "验证手动停止关窗",
      origin: {
        ...succeedTask.origin!,
        quickInputId: randomUUID(),
        backgroundRuntime: "terminal",
      },
    };
    const stopRun = await store.createQuickInputRun(
      stopTask,
      root,
      "term-stop",
      "term-stop",
    );
    runtimeStop.wake();
    const stopRunning = await waitForRunStatus(
      store,
      stopRun.id,
      (r) =>
        r.status === "running" &&
        r.executionLease?.kind === "quick-input-terminal",
      45_000,
    );
    const stopSessionId = stopRunning.executionLease!.terminalSessionId;
    assert.ok(!existingIds.has(stopSessionId));
    const stopSession = manager.getSession(stopSessionId)!;
    const stopPanel = manager.listPanels(stopSessionId)[0]!;
    const stopPanePid = await tmuxService.readPaneProcessId(
      buildPaneTarget(stopSession, tmuxService, stopPanel),
    );
    const stopChildDeadline = Date.now() + 10_000;
    while (
      (await terminalChildren(stopPanePid)).length === 0 &&
      Date.now() < stopChildDeadline
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(
      (await terminalChildren(stopPanePid)).length > 0,
      "expected live fake-codex child before manual stop",
    );
    await runtimeStop.stop(stopRun.id);
    const stoppedDone = await waitForRunStatus(
      store,
      stopRun.id,
      (r) => r.status === "cancelled",
      45_000,
    );
    assert.equal(stoppedDone.executionLease, null);
    assert.equal(
      manager.getSession(stopSessionId),
      undefined,
      "cancelled ephemeral terminal must be deleted",
    );
    assert.equal(
      await tmuxService.hasSession({
        sessionName: stopSession.tmuxSessionName!,
        socketPath,
      }),
      false,
      "cancelled tmux session must be deleted",
    );

    // Case 9a: Abandoned stopping/provider_stop_unconfirmed run on an idle zsh shell (0 children, live panePid) reconciles to cancelled automatically
    const idleSession = await createTerminalSession(
      manager,
      { projectId, cwd: root, runtimePreference: "tmux" },
      { ...terminalOptions, strictDefaultPanel: true, activate: false },
    );
    const idlePanel = manager.listPanels(idleSession.id)[0]!;
    const idleTarget = buildPaneTarget(idleSession, tmuxService, idlePanel);
    const idlePanePid = await tmuxService.readPaneProcessId(idleTarget);
    const idleOpId = `op-idle-${randomUUID()}`;
    await tmuxService.setPaneOption(
      idleTarget,
      TMUX_AGENT_PREPARE_EXIT_OPTION,
      `exit:${idleOpId}:1`,
    );
    const idleStuckTask: ScheduledTask = {
      ...succeedTask,
      id: randomUUID(),
      name: "验证空闲终端停止自愈",
      origin: {
        ...succeedTask.origin!,
        quickInputId: randomUUID(),
        backgroundRuntime: "terminal",
      },
    };
    const idleStuckRun = await store.createQuickInputRun(
      idleStuckTask,
      root,
      "term-stuck-idle",
      "term-stuck-idle",
    );
    const ownerId = (runtimeStop as unknown as { ownerId: string }).ownerId;
    const nowIso = new Date().toISOString();
    await store.claimNextRun(ownerId, nowIso);
    await store.setRunOwnerPid(idleStuckRun.id, ownerId, idlePanePid);
    await store.setRunExecutionLease(idleStuckRun.id, ownerId, {
      kind: "quick-input-terminal",
      survivesRestart: true,
      terminalSessionId: idleSession.id,
      panelId: idlePanel.id,
      operationId: idleOpId,
      initialTurnCount: 0,
      deadlineAt: Date.now() + 60_000,
    });
    await store.putBinding(idleStuckRun.id, {
      terminalSessionId: idleSession.id,
      panelId: idlePanel.id,
      attachmentState: "failed",
      error: "provider_stop_unconfirmed",
    });
    await store.requestRunStop(idleStuckRun.id, nowIso);
    runtimeStop.wake();
    const idleRecovered = await waitForRunStatus(
      store,
      idleStuckRun.id,
      (r) => r.status === "cancelled",
      15_000,
    );
    assert.equal(idleRecovered.executionLease, null);
    assert.equal(idleRecovered.terminalBinding?.attachmentState, "ready");
    assert.equal(idleRecovered.terminalBinding?.error, undefined);

    // Case 9b: Abandoned stopping/provider_stop_unconfirmed run with a live child stays stopping on passive tick, then cancels on explicit retry stop
    await tmuxService.sendKeySequence(idleTarget, [
      { type: "literal", value: "sleep 60" },
      { type: "key", key: "Enter" },
    ]);
    const childDeadline = Date.now() + 10_000;
    while (
      (await terminalChildren(idlePanePid)).length === 0 &&
      Date.now() < childDeadline
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(
      (await terminalChildren(idlePanePid)).length > 0,
      "expected live child process in pane",
    );
    const busyOpId = `op-busy-${randomUUID()}`;
    await tmuxService.setPaneOption(
      idleTarget,
      TMUX_AGENT_PREPARE_EXIT_OPTION,
      `pending:${busyOpId}`,
    );
    const busyStuckTask: ScheduledTask = {
      ...succeedTask,
      id: randomUUID(),
      name: "验证重试停止强杀残留进程",
      origin: {
        ...succeedTask.origin!,
        quickInputId: randomUUID(),
        backgroundRuntime: "terminal",
      },
    };
    const busyStuckRun = await store.createQuickInputRun(
      busyStuckTask,
      root,
      "term-stuck-busy",
      "term-stuck-busy",
    );
    const busyNow = new Date().toISOString();
    await store.claimNextRun(ownerId, busyNow);
    await store.setRunOwnerPid(busyStuckRun.id, ownerId, idlePanePid);
    await store.setRunExecutionLease(busyStuckRun.id, ownerId, {
      kind: "quick-input-terminal",
      survivesRestart: true,
      terminalSessionId: idleSession.id,
      panelId: idlePanel.id,
      operationId: busyOpId,
      initialTurnCount: 0,
      deadlineAt: Date.now() + 60_000,
    });
    await store.putBinding(busyStuckRun.id, {
      terminalSessionId: idleSession.id,
      panelId: idlePanel.id,
      attachmentState: "failed",
      error: "provider_stop_unconfirmed",
    });
    await store.requestRunStop(busyStuckRun.id, busyNow);
    await (runtimeStop as unknown as { runPass: () => Promise<void> }).runPass();
    const stillStopping = await store.getRun(busyStuckRun.id);
    assert.equal(
      stillStopping?.status,
      "stopping",
      "passive tick must not falsely cancel while child process is alive",
    );
    const retried = await runtimeStop.stop(busyStuckRun.id);
    assert.equal(retried.status, "cancelled");
    assert.equal(retried.executionLease, null);
    assert.equal(retried.terminalBinding?.attachmentState, "ready");
    assert.equal(
      (await terminalChildren(idlePanePid)).length,
      0,
      "retry stop must terminate lingering child process",
    );

    // Case 10: Restart adoption of a legacy stopping/provider_stop_unconfirmed run whose Codex already exited cancels & cleans up ephemeral terminal
    const legacySession = await createTerminalSession(
      manager,
      { projectId, cwd: root, runtimePreference: "tmux" },
      { ...terminalOptions, strictDefaultPanel: true, activate: false },
    );
    const legacyPanel = manager.listPanels(legacySession.id)[0]!;
    const legacyTarget = buildPaneTarget(legacySession, tmuxService, legacyPanel);
    const legacyPanePid = await tmuxService.readPaneProcessId(legacyTarget);
    const legacyOpId = `op-legacy-${randomUUID()}`;
    await tmuxService.setPaneOption(
      legacyTarget,
      TMUX_AGENT_PREPARE_EXIT_OPTION,
      `exit:${legacyOpId}:1`,
    );
    const legacyTask: ScheduledTask = {
      ...succeedTask,
      id: randomUUID(),
      name: "验证重启接管历史卡死停止任务",
      origin: {
        ...succeedTask.origin!,
        quickInputId: randomUUID(),
        backgroundRuntime: "terminal",
      },
    };
    const legacyRun = await store.createQuickInputRun(
      legacyTask,
      root,
      "term-legacy-stop",
      "term-legacy-stop",
    );
    const legacyNow = new Date().toISOString();
    await store.claimNextRun("previous-backend-owner", legacyNow);
    await store.setRunOwnerPid(legacyRun.id, "previous-backend-owner", legacyPanePid);
    await store.setRunExecutionLease(legacyRun.id, "previous-backend-owner", {
      kind: "quick-input-terminal",
      survivesRestart: true,
      terminalSessionId: legacySession.id,
      panelId: legacyPanel.id,
      operationId: legacyOpId,
      initialTurnCount: 0,
      deadlineAt: Date.now() + 60_000,
    });
    await store.putBinding(legacyRun.id, {
      terminalSessionId: legacySession.id,
      panelId: legacyPanel.id,
      attachmentState: "failed",
      error: "provider_stop_unconfirmed",
    });
    await store.requestRunStop(legacyRun.id, legacyNow);
    runtimeStop.wake();
    const legacyCancelled = await waitForRunStatus(
      store,
      legacyRun.id,
      (r) => r.status === "cancelled",
      15_000,
    );
    assert.equal(legacyCancelled.executionLease, null);
    assert.equal(
      manager.getSession(legacySession.id),
      undefined,
      "adopted stopped ephemeral terminal must be deleted",
    );
  } finally {
    await runtimeStop.dispose();
  }
}

export async function waitForRunStatus(
  store: ScheduledTaskStore,
  runId: string,
  predicate: (run: ScheduledRun) => boolean,
  timeoutMs = 45_000,
): Promise<ScheduledRun> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await store.getRun(runId);
    if (current && predicate(current)) return current;
    await new Promise((r) => setTimeout(r, 100));
  }
  const latest = await store.getRun(runId);
  throw new Error(`Timed out waiting for run ${runId}; latest=${JSON.stringify(latest)}`);
}
