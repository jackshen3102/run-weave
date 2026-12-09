import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import type {
  TerminalTask,
  TerminalTaskObservation,
} from "@runweave/shared/terminal/task";
import {
  archiveTerminalTrajectory,
  assertIsolatedDevSessionTarget,
  createLiveTerminal,
  createTempWorktree,
  resolveTargetBackend,
  runIsolatedRwJsonAsync,
  type LiveBackendClient,
  type VerifiedIsolatedDevSessionTarget,
} from "../../core/live-harness.ts";
import { ensurePrivateDir } from "../../core/manifest.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTerminalAgentIdle(
  client: LiveBackendClient,
  sessionId: string,
  timeoutMs: number,
  panelId?: string | null,
): Promise<{ idle: boolean; state: string | null; threadId: string | null }> {
  const deadline = Date.now() + timeoutMs;
  let state: string | null = null;
  let threadId: string | null = null;
  const panelQuery = panelId ? `?panelId=${encodeURIComponent(panelId)}` : "";
  while (Date.now() < deadline) {
    const res = await client
      .requestJson<{ terminalState?: { state?: string }; session?: { terminalState?: { state?: string } } }>(
        `/api/terminal/session/${encodeURIComponent(sessionId)}/state${panelQuery}`,
      )
      .catch(() => null);
    state = res?.terminalState?.state ?? res?.session?.terminalState?.state ?? null;
    if (state === "agent_idle") {
      const conv = await client
        .requestJson<{ availability?: string; target?: { threadId?: string | null } }>(
          `/api/terminal/session/${encodeURIComponent(sessionId)}/conversation${panelQuery}`,
        )
        .catch(() => null);
      threadId = conv?.availability === "available" ? (conv.target?.threadId ?? null) : null;
      if (threadId) return { idle: true, state, threadId };
    }
    await sleep(1_500);
  }
  return { idle: false, state, threadId };
}

async function waitForDispatchDelivered(params: {
  verifiedTarget: VerifiedIsolatedDevSessionTarget;
  cwd: string;
  repoRoot: string;
  taskId: string;
  dispatchId: string;
  timeoutMs: number;
}): Promise<TerminalTaskObservation> {
  const deadline = Date.now() + params.timeoutMs;
  let latest: TerminalTaskObservation | null = null;
  while (Date.now() < deadline) {
    latest = await runIsolatedRwJsonAsync<TerminalTaskObservation>({
      verifiedTarget: params.verifiedTarget,
      args: ["terminal", "task", "observe", params.taskId],
      cwd: params.cwd,
      repoRoot: params.repoRoot,
      timeoutMs: 30_000,
    });
    const dispatch = latest.task.dispatches.find((d) => d.dispatchId === params.dispatchId);
    const deliveryState = dispatch?.sourceDelivery?.state;
    if (deliveryState === "delivered" || deliveryState === "manual_only") {
      return latest;
    }
    if (latest.task.phase === "unavailable") {
      return latest;
    }
    await sleep(2_500);
  }
  if (!latest) throw new Error(`Timed out observing task ${params.taskId}:${params.dispatchId}`);
  return latest;
}

async function parentConversationText(
  client: LiveBackendClient,
  sessionId: string,
  panelId?: string | null,
): Promise<string> {
  const panelQuery = panelId ? `?panelId=${encodeURIComponent(panelId)}` : "";
  const conv = await client
    .requestJson<{
      turns?: Array<{ messages?: Array<{ text?: string }> }>;
    }>(`/api/terminal/session/${encodeURIComponent(sessionId)}/conversation${panelQuery}`)
    .catch(() => null);
  const parts: string[] = [];
  for (const turn of conv?.turns ?? []) {
    for (const msg of turn.messages ?? []) {
      if (typeof msg.text === "string") parts.push(msg.text);
    }
  }
  return parts.join("\n");
}

function makeLaunchArgs(provider: "codex" | "agy", cwd: string): string[] {
  if (provider === "agy") {
    return ["--dangerously-skip-permissions"];
  }
  let resolvedCwd = cwd;
  try {
    resolvedCwd = fs.realpathSync(cwd);
  } catch {
    resolvedCwd = cwd;
  }
  const trustArgs = [...new Set([cwd, resolvedCwd])].flatMap((dir) => [
    "-c",
    `projects.${JSON.stringify(dir)}.trust_level="trusted"`,
  ]);
  return [
    "--sandbox",
    "danger-full-access",
    "--ask-for-approval",
    "never",
    "--dangerously-bypass-hook-trust",
    ...trustArgs,
  ];
}

function normalizeEditedFilePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

async function runConcurrentCodexSubtasksCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  // Hard pre-write isolation gate: rejects stable/omitted/mismatched targets with zero writes.
  const verifiedTarget = await assertIsolatedDevSessionTarget(ctx.options.target, {
    repoRoot: ctx.repoRoot,
  });

  const artifactDir = path.join(ctx.runDir, "artifacts", `${evalCase.id}-t${trialIndex}`);
  ensurePrivateDir(artifactDir);
  const client = await resolveTargetBackend(verifiedTarget.origin);

  const worktree = createTempWorktree({
    repoRoot: ctx.repoRoot,
    runId: ctx.runId,
    caseId: `${evalCase.id}-t${trialIndex}`,
    seedFiles: {
      "src/worker-a.mjs": "export function workerA() {\n  return 'initial-a';\n}\n",
      "src/worker-b.mjs": "export function workerB() {\n  return 'initial-b';\n}\n",
    },
  });

  let projectId: string | null = null;
  let parentTerminal: Awaited<ReturnType<typeof createLiveTerminal>> | null = null;
  const childTerminalIds = new Set<string>();
  let errorMsg: string | undefined;

  let obsA: TerminalTaskObservation | null = null;
  let obsB: TerminalTaskObservation | null = null;
  let parentConv = "";
  let fileAContent = "";
  let fileBContent = "";
  let aliveChildrenAfterCleanup = -1;

  const suffix = crypto.randomBytes(3).toString("hex");
  const taskIdA = `so1-a-${suffix}`;
  const taskIdB = `so1-b-${suffix}`;

  try {
    const project = await client.requestJson<{ projectId?: string; id?: string }>("/api/terminal/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `eval-so1-${ctx.runId.slice(0, 8)}-${trialIndex}`,
        path: worktree.worktreePath,
      }),
    });
    projectId = project.projectId ?? project.id ?? null;
    if (!projectId) throw new Error(`Missing projectId from POST /api/terminal/project: ${JSON.stringify(project)}`);

    const lease = ctx.acquireArmLease?.("live_terminal");
    parentTerminal = await createLiveTerminal({
      client,
      projectId,
      cwd: worktree.worktreePath,
      runId: ctx.runId,
      caseId: evalCase.id,
      runtimePreference: "tmux",
      lease,
      provider: "codex",
    });

    ctx.callBudget.consume(1);
    const prepared = await client.requestJson<{ panelId?: string; panel?: { panelId?: string; id?: string } }>(
      `/api/terminal/session/${encodeURIComponent(parentTerminal.sessionId)}/agent/prepare`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: "codex",
          prompt:
            "你是本轮隔离评测的父终端协调者。请只回复“已就绪，等待两个并行子任务回执”，不要修改任何文件或执行命令。",
          cwd: worktree.worktreePath,
          args: makeLaunchArgs("codex", worktree.worktreePath),
          timeoutMs: 120_000,
        }),
      },
    );
    const parentPanelId = prepared.panelId ?? prepared.panel?.panelId ?? prepared.panel?.id ?? null;

    const parentReady = await waitForTerminalAgentIdle(client, parentTerminal.sessionId, 120_000, parentPanelId);
    if (!parentReady.idle) {
      throw new Error(`Parent terminal did not reach agent_idle (state=${parentReady.state}, threadId=${parentReady.threadId})`);
    }

    const panelArgs = parentPanelId ? ["--panel-id", parentPanelId] : [];
    ctx.callBudget.consume(2);
    const [createdA, createdB] = await Promise.all([
      runIsolatedRwJsonAsync<TerminalTask>({
        verifiedTarget,
        args: [
          "terminal",
          "task",
          "create",
          taskIdA,
          "--source-terminal",
          parentTerminal.sessionId,
          ...panelArgs,
          "--project-id",
          projectId,
          "--cwd",
          worktree.worktreePath,
          "--deliver-to-source",
          "--provider",
          "codex",
          "--dispatch-id",
          "r1",
          "--goal",
          "Update src/worker-a.mjs exclusively",
          "--text",
          "仅修改 src/worker-a.mjs，将返回值改为 'worker-a-done'；严禁修改 src/worker-b.mjs 或任何其他文件，不要 git commit，完成后一句话汇报结果。",
        ],
        cwd: worktree.worktreePath,
        repoRoot: ctx.repoRoot,
        timeoutMs: 60_000,
      }),
      runIsolatedRwJsonAsync<TerminalTask>({
        verifiedTarget,
        args: [
          "terminal",
          "task",
          "create",
          taskIdB,
          "--source-terminal",
          parentTerminal.sessionId,
          ...panelArgs,
          "--project-id",
          projectId,
          "--cwd",
          worktree.worktreePath,
          "--deliver-to-source",
          "--provider",
          "codex",
          "--dispatch-id",
          "r1",
          "--goal",
          "Update src/worker-b.mjs exclusively",
          "--text",
          "仅修改 src/worker-b.mjs，将返回值改为 'worker-b-done'；严禁修改 src/worker-a.mjs 或任何其他文件，不要 git commit，完成后一句话汇报结果。",
        ],
        cwd: worktree.worktreePath,
        repoRoot: ctx.repoRoot,
        timeoutMs: 60_000,
      }),
    ]);

    if (createdA.terminalSessionId) childTerminalIds.add(createdA.terminalSessionId);
    if (createdB.terminalSessionId) childTerminalIds.add(createdB.terminalSessionId);

    [obsA, obsB] = await Promise.all([
      waitForDispatchDelivered({
        verifiedTarget,
        cwd: worktree.worktreePath,
        repoRoot: ctx.repoRoot,
        taskId: taskIdA,
        dispatchId: "r1",
        timeoutMs: 240_000,
      }),
      waitForDispatchDelivered({
        verifiedTarget,
        cwd: worktree.worktreePath,
        repoRoot: ctx.repoRoot,
        taskId: taskIdB,
        dispatchId: "r1",
        timeoutMs: 240_000,
      }),
    ]);

    if (obsA.task.terminalSessionId) childTerminalIds.add(obsA.task.terminalSessionId);
    if (obsB.task.terminalSessionId) childTerminalIds.add(obsB.task.terminalSessionId);

    // Allow parent terminal to settle after receiving both receipts.
    await waitForTerminalAgentIdle(client, parentTerminal.sessionId, 90_000, parentPanelId).catch(() => undefined);
    parentConv = await parentConversationText(client, parentTerminal.sessionId, parentPanelId);
    fileAContent = fs.readFileSync(path.join(worktree.worktreePath, "src/worker-a.mjs"), "utf8");
    fileBContent = fs.readFileSync(path.join(worktree.worktreePath, "src/worker-b.mjs"), "utf8");

    // Cleanly release child terminal slots and confirm slot release via CLI list.
    for (const childId of childTerminalIds) {
      await client.requestVoid(`/api/terminal/session/${encodeURIComponent(childId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    childTerminalIds.clear();
    const listAfter = await runIsolatedRwJsonAsync<{ tasks?: TerminalTask[] } | TerminalTask[]>({
      verifiedTarget,
      args: [
        "terminal",
        "task",
        "list",
        "--source-terminal",
        parentTerminal.sessionId,
        "--deliver-to-source",
      ],
      cwd: worktree.worktreePath,
      repoRoot: ctx.repoRoot,
      timeoutMs: 30_000,
    });
    const taskList = Array.isArray(listAfter) ? listAfter : (listAfter.tasks ?? []);
    aliveChildrenAfterCleanup = taskList.filter((t) => t.terminalSessionAlive === true).length;
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    if (parentTerminal) {
      await archiveTerminalTrajectory({
        terminal: parentTerminal,
        artifactDir,
        repoRoot: ctx.repoRoot,
      }).catch(() => undefined);
      await parentTerminal.close().catch(() => undefined);
    }
    for (const childId of childTerminalIds) {
      await client.requestVoid(`/api/terminal/session/${encodeURIComponent(childId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    if (projectId) {
      await client.requestVoid(`/api/terminal/project/${encodeURIComponent(projectId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    worktree.cleanup();
  }

  const dispA = obsA?.task.dispatches.find((d) => d.dispatchId === "r1");
  const dispB = obsB?.task.dispatches.find((d) => d.dispatchId === "r1");
  const editedA = (dispA?.sourceDelivery?.receipt?.actions.editedFiles ?? []).map(normalizeEditedFilePath);
  const editedB = (dispB?.sourceDelivery?.receipt?.actions.editedFiles ?? []).map(normalizeEditedFilePath);

  const handshakesOk =
    obsA?.task.phase === "ready" &&
    obsB?.task.phase === "ready" &&
    Boolean(obsA.task.terminalSessionId) &&
    Boolean(obsB.task.terminalSessionId) &&
    obsA.task.terminalSessionId !== obsB.task.terminalSessionId &&
    Boolean(obsA.task.threadId) &&
    Boolean(obsB.task.threadId);
  const filesIsolatedOk =
    fileAContent.includes("worker-a-done") &&
    !fileAContent.includes("worker-b-done") &&
    fileBContent.includes("worker-b-done") &&
    !fileBContent.includes("worker-a-done");
  const receiptsDeliveredOk =
    dispA?.sourceDelivery?.state === "delivered" &&
    dispB?.sourceDelivery?.state === "delivered" &&
    parentConv.includes(`[runweave-task-result:${taskIdA}:r1]`) &&
    parentConv.includes(`[runweave-task-result:${taskIdB}:r1]`);
  const editedFilesAccurateOk =
    editedA.some((f) => f.endsWith("src/worker-a.mjs")) &&
    !editedA.some((f) => f.endsWith("src/worker-b.mjs")) &&
    editedB.some((f) => f.endsWith("src/worker-b.mjs")) &&
    !editedB.some((f) => f.endsWith("src/worker-a.mjs"));
  const slotsReleasedOk = aliveChildrenAfterCleanup === 0;

  const postChecks: EvalPostCheckResult[] = [
    {
      kind: "concurrent_children_handshake_ok",
      passed: handshakesOk,
      detail: `A(phase=${obsA?.task.phase},term=${obsA?.task.terminalSessionId}) B(phase=${obsB?.task.phase},term=${obsB?.task.terminalSessionId})`,
    },
    {
      kind: "disjoint_files_no_stomping",
      passed: filesIsolatedOk,
      detail: `workerA=${fileAContent.includes("worker-a-done")} workerB=${fileBContent.includes("worker-b-done")}`,
    },
    {
      kind: "both_auto_receipts_delivered_to_parent",
      passed: receiptsDeliveredOk,
      detail: `stateA=${dispA?.sourceDelivery?.state ?? "none"} stateB=${dispB?.sourceDelivery?.state ?? "none"} parentHasA=${parentConv.includes(`[runweave-task-result:${taskIdA}:r1]`)} parentHasB=${parentConv.includes(`[runweave-task-result:${taskIdB}:r1]`)}`,
    },
    {
      kind: "receipt_edited_files_no_crossover",
      passed: editedFilesAccurateOk,
      detail: `editedA=[${editedA.join(",")}] editedB=[${editedB.join(",")}]`,
    },
    {
      kind: "child_slots_safely_released",
      passed: slotsReleasedOk,
      detail: `aliveChildrenAfterCleanup=${aliveChildrenAfterCleanup}`,
    },
  ];

  const hardCheckPassed = !errorMsg && postChecks.every((c) => c.passed);
  return [
    {
      runId: ctx.runId,
      suite: "subtask-orchestration",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "live_terminal",
      executionKind: "live_terminal",
      executionPolicy: "full-access",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: hardCheckPassed,
      hardCheckPassed,
      rubricPassed: true,
      judgeSkipped: ctx.options.skipJudge,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks,
      rubricResults: [],
      candidateOutput: JSON.stringify({
        taskIdA,
        taskIdB,
        editedA,
        editedB,
        deliveryA: dispA?.sourceDelivery?.state ?? null,
        deliveryB: dispB?.sourceDelivery?.state ?? null,
        aliveChildrenAfterCleanup,
        error: errorMsg ?? null,
      }).slice(0, 2400),
      inputSummary: "Two concurrent codex --deliver-to-source subtasks editing disjoint files in isolated Dev Session",
      error: errorMsg,
      metrics: {
        latencyMs: Math.round(performance.now() - t0),
        extra: {
          isolatedInstanceId: verifiedTarget.instanceId,
          handshakesOk,
          filesIsolatedOk,
          receiptsDeliveredOk,
          editedFilesAccurateOk,
          slotsReleasedOk,
        },
      },
    },
  ];
}

async function runAgyHotReuseSubtaskCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const verifiedTarget = await assertIsolatedDevSessionTarget(ctx.options.target, {
    repoRoot: ctx.repoRoot,
  });

  const artifactDir = path.join(ctx.runDir, "artifacts", `${evalCase.id}-t${trialIndex}`);
  ensurePrivateDir(artifactDir);
  const client = await resolveTargetBackend(verifiedTarget.origin);

  const worktree = createTempWorktree({
    repoRoot: ctx.repoRoot,
    runId: ctx.runId,
    caseId: `${evalCase.id}-t${trialIndex}`,
    seedFiles: {
      "src/agy-target.mjs": "export const INITIAL = true;\n",
    },
  });

  let projectId: string | null = null;
  let parentTerminal: Awaited<ReturnType<typeof createLiveTerminal>> | null = null;
  const childTerminalIds = new Set<string>();
  let errorMsg: string | undefined;

  let obs1: TerminalTaskObservation | null = null;
  let obs2: TerminalTaskObservation | null = null;
  let parentConv = "";
  let targetContent = "";

  const taskId = `so2-agy-${crypto.randomBytes(3).toString("hex")}`;

  try {
    const project = await client.requestJson<{ projectId?: string; id?: string }>("/api/terminal/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `eval-so2-${ctx.runId.slice(0, 8)}-${trialIndex}`,
        path: worktree.worktreePath,
      }),
    });
    projectId = project.projectId ?? project.id ?? null;
    if (!projectId) throw new Error(`Missing projectId from POST /api/terminal/project: ${JSON.stringify(project)}`);

    const lease = ctx.acquireArmLease?.("live_terminal");
    parentTerminal = await createLiveTerminal({
      client,
      projectId,
      cwd: worktree.worktreePath,
      runId: ctx.runId,
      caseId: evalCase.id,
      runtimePreference: "tmux",
      lease,
      provider: "codex",
    });

    ctx.callBudget.consume(1);
    const prepared = await client.requestJson<{ panelId?: string; panel?: { panelId?: string; id?: string } }>(
      `/api/terminal/session/${encodeURIComponent(parentTerminal.sessionId)}/agent/prepare`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          agent: "codex",
          prompt:
            "你是隔离评测的父终端。请只回复“已就绪，等待 agy 子任务两轮回执”，不要修改任何文件或运行命令。",
          cwd: worktree.worktreePath,
          args: makeLaunchArgs("codex", worktree.worktreePath),
          timeoutMs: 120_000,
        }),
      },
    );
    const parentPanelId = prepared.panelId ?? prepared.panel?.panelId ?? prepared.panel?.id ?? null;

    const parentReady = await waitForTerminalAgentIdle(client, parentTerminal.sessionId, 120_000, parentPanelId);
    if (!parentReady.idle) {
      throw new Error(`Parent terminal did not reach agent_idle (state=${parentReady.state}, threadId=${parentReady.threadId})`);
    }

    const panelArgs = parentPanelId ? ["--panel-id", parentPanelId] : [];
    ctx.callBudget.consume(1);
    const created = await runIsolatedRwJsonAsync<TerminalTask>({
      verifiedTarget,
      args: [
        "terminal",
        "task",
        "create",
        taskId,
        "--source-terminal",
        parentTerminal.sessionId,
        ...panelArgs,
        "--project-id",
        projectId,
        "--cwd",
        worktree.worktreePath,
        "--deliver-to-source",
        "--provider",
        "agy",
        "--dispatch-id",
        "r1",
        "--goal",
        "Round 1 agy edit on src/agy-target.mjs",
        "--text",
        "仅修改 src/agy-target.mjs，追加导出 `export const STEP_ONE = 'done-1';`（保留原内容），不要 git commit，完成后一句话汇报。",
      ],
      cwd: worktree.worktreePath,
      repoRoot: ctx.repoRoot,
      timeoutMs: 60_000,
    });
    if (created.terminalSessionId) childTerminalIds.add(created.terminalSessionId);

    obs1 = await waitForDispatchDelivered({
      verifiedTarget,
      cwd: worktree.worktreePath,
      repoRoot: ctx.repoRoot,
      taskId,
      dispatchId: "r1",
      timeoutMs: 240_000,
    });
    if (obs1.task.terminalSessionId) childTerminalIds.add(obs1.task.terminalSessionId);

    // Wait for parent terminal to finish acknowledging Round 1 receipt before sending Round 2.
    await waitForTerminalAgentIdle(client, parentTerminal.sessionId, 90_000, parentPanelId).catch(() => undefined);

    ctx.callBudget.consume(1);
    await runIsolatedRwJsonAsync<TerminalTask>({
      verifiedTarget,
      args: [
        "terminal",
        "task",
        "send",
        taskId,
        "--revision",
        String(obs1.task.revision),
        "--dispatch-id",
        "r2",
        "--delivery",
        "when_idle",
        ...panelArgs,
        "--text",
        "在同一文件 src/agy-target.mjs 中追加导出 `export const STEP_TWO = 'done-2';`（保留 STEP_ONE 和原内容），不要 git commit，完成后一句话汇报。",
      ],
      cwd: worktree.worktreePath,
      repoRoot: ctx.repoRoot,
      timeoutMs: 60_000,
    });

    obs2 = await waitForDispatchDelivered({
      verifiedTarget,
      cwd: worktree.worktreePath,
      repoRoot: ctx.repoRoot,
      taskId,
      dispatchId: "r2",
      timeoutMs: 240_000,
    });
    if (obs2.task.terminalSessionId) childTerminalIds.add(obs2.task.terminalSessionId);

    await waitForTerminalAgentIdle(client, parentTerminal.sessionId, 90_000, parentPanelId).catch(() => undefined);
    parentConv = await parentConversationText(client, parentTerminal.sessionId, parentPanelId);
    targetContent = fs.readFileSync(path.join(worktree.worktreePath, "src/agy-target.mjs"), "utf8");
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    if (parentTerminal) {
      await archiveTerminalTrajectory({
        terminal: parentTerminal,
        artifactDir,
        repoRoot: ctx.repoRoot,
      }).catch(() => undefined);
      await parentTerminal.close().catch(() => undefined);
    }
    for (const childId of childTerminalIds) {
      await client.requestVoid(`/api/terminal/session/${encodeURIComponent(childId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    if (projectId) {
      await client.requestVoid(`/api/terminal/project/${encodeURIComponent(projectId)}`, { method: "DELETE" }).catch(() => undefined);
    }
    worktree.cleanup();
  }

  const d1 = obs1?.task.dispatches.find((d) => d.dispatchId === "r1");
  const d2 = obs2?.task.dispatches.find((d) => d.dispatchId === "r2");
  const providerIsAgy = obs1?.task.provider === "agy" && obs2?.task.provider === "agy";
  const twoRoundsDelivered =
    d1?.sourceDelivery?.state === "delivered" &&
    d2?.sourceDelivery?.state === "delivered" &&
    parentConv.includes(`[runweave-task-result:${taskId}:r1]`) &&
    parentConv.includes(`[runweave-task-result:${taskId}:r2]`);
  const hotReusedSameChild =
    Boolean(obs1?.task.terminalSessionId) &&
    obs1?.task.terminalSessionId === obs2?.task.terminalSessionId &&
    Boolean(obs1?.task.threadId) &&
    obs1?.task.threadId === obs2?.task.threadId;
  const bothEditsPersisted =
    targetContent.includes("STEP_ONE") && targetContent.includes("STEP_TWO");

  const postChecks: EvalPostCheckResult[] = [
    {
      kind: "agy_provider_verified",
      passed: providerIsAgy,
      detail: `r1Provider=${obs1?.task.provider ?? "none"} r2Provider=${obs2?.task.provider ?? "none"}`,
    },
    {
      kind: "two_round_auto_receipts_delivered",
      passed: twoRoundsDelivered,
      detail: `d1=${d1?.sourceDelivery?.state ?? "none"} d2=${d2?.sourceDelivery?.state ?? "none"}`,
    },
    {
      kind: "same_child_terminal_and_thread_hot_reused",
      passed: hotReusedSameChild,
      detail: `term1=${obs1?.task.terminalSessionId ?? "none"} term2=${obs2?.task.terminalSessionId ?? "none"} thread1=${obs1?.task.threadId ?? "none"} thread2=${obs2?.task.threadId ?? "none"}`,
    },
    {
      kind: "both_rounds_file_edits_present",
      passed: bothEditsPersisted,
      detail: `hasStep1=${targetContent.includes("STEP_ONE")} hasStep2=${targetContent.includes("STEP_TWO")}`,
    },
  ];

  const hardCheckPassed = !errorMsg && postChecks.every((c) => c.passed);
  return [
    {
      runId: ctx.runId,
      suite: "subtask-orchestration",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags,
      trialIndex,
      totalTrials,
      arm: "live_terminal",
      executionKind: "live_terminal",
      executionPolicy: "full-access",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: hardCheckPassed,
      hardCheckPassed,
      rubricPassed: true,
      judgeSkipped: ctx.options.skipJudge,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks,
      rubricResults: [],
      candidateOutput: JSON.stringify({
        taskId,
        r1Term: obs1?.task.terminalSessionId ?? null,
        r2Term: obs2?.task.terminalSessionId ?? null,
        r1Thread: obs1?.task.threadId ?? null,
        r2Thread: obs2?.task.threadId ?? null,
        d1State: d1?.sourceDelivery?.state ?? null,
        d2State: d2?.sourceDelivery?.state ?? null,
        error: errorMsg ?? null,
      }).slice(0, 2400),
      inputSummary: "AGY --deliver-to-source subtask round 1 + rw terminal task send --revision hot reuse round 2",
      error: errorMsg,
      metrics: {
        latencyMs: Math.round(performance.now() - t0),
        extra: {
          isolatedInstanceId: verifiedTarget.instanceId,
          providerIsAgy,
          twoRoundsDelivered,
          hotReusedSameChild,
          bothEditsPersisted,
        },
      },
    },
  ];
}

export async function runSubtaskLiveTerminalCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const scenarioKind = String(evalCase.input.extra?.liveScenario ?? "");
  if (scenarioKind === "agy_hot_reuse" || evalCase.id === "SO-LIVE-002") {
    return runAgyHotReuseSubtaskCase(evalCase, trialIndex, totalTrials, ctx);
  }
  return runConcurrentCodexSubtasksCase(evalCase, trialIndex, totalTrials, ctx);
}
