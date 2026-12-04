import type {
  TaskDispatchReceiptOutcome, TaskDispatchReceiptSummary, TaskDispatchSourceDelivery,
  TaskSourceDeliveryManualReason, TerminalTask, TerminalTaskDispatch,
} from "@runweave/shared/terminal/task";
import type { AppServerHistoryGateway } from "../../work-history/app-server-history-gateway";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { buildPaneTarget } from "../application/panel-common";
import type { TerminalSessionManager } from "../manager/manager";
import { type BoundSourceReply, TerminalInputBusyError, writeToSourceConversation } from "../source-reply";
import { TMUX_AGENT_PREPARE_EXIT_OPTION } from "../tmux/service";
import { buildAndPersistTaskReceipt, formatTaskResultDeliveryText } from "./receipt";
import type { TerminalTaskService } from "./service";
import type { TerminalTaskStore } from "./store";

const SHELL_IDLE_STARTUP_TIMEOUT_MS = 15_000;
const BOOTSTRAP_HANDSHAKE_TIMEOUT_MS = 120_000;
const WRITTEN_CORRELATION_TIMEOUT_MS = 60_000;

export interface SourceDeliveryStepContext {
  store: TerminalTaskStore;
  tasks: TerminalTaskService;
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  history: AppServerHistoryGateway;
  bindings: Map<string, BoundSourceReply>;
  deliveryTexts: Map<string, string>;
  clearDispatchBinding: (taskId: string, dispatchId: string) => void;
}

export function bindingKey(taskId: string, dispatchId: string): string {
  return `${taskId}\u0000${dispatchId}`;
}

export function parseTimestampMs(iso: string | undefined | null, fallbackMs: number): number {
  if (!iso) return fallbackMs;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallbackMs;
}

export function shouldStillCollectReceipt(task: TerminalTask, dispatch: TerminalTaskDispatch): boolean {
  if (task.control !== "supervisor") return false;
  const delivery = dispatch.sourceDelivery;
  if (!delivery || delivery.receipt) return false;
  if (delivery.state === "not_ready") return true;
  return delivery.state === "manual_only" &&
    (delivery.manualReason === "parent_had_input" || delivery.manualReason === "parent_target_changed" || delivery.manualReason === "parent_deleted");
}

async function readPrepareExitCode(ctx: SourceDeliveryStepContext, task: TerminalTask): Promise<string | null> {
  if (!task.launchOperationId || !task.terminalSessionId || !task.panelId || !ctx.options.tmuxService) return null;
  const session = ctx.manager.getSession(task.terminalSessionId);
  const panel = ctx.manager.getPanel(task.panelId);
  if (!session || session.runtimeKind !== "tmux" || !panel || panel.status !== "running") return null;
  const raw = await ctx.options.tmuxService.readPaneOption(buildPaneTarget(session, ctx.options.tmuxService, panel), TMUX_AGENT_PREPARE_EXIT_OPTION);
  const prefix = `exit:${task.launchOperationId}:`;
  return raw && raw.startsWith(prefix) ? raw.slice(prefix.length) || "unknown" : null;
}

export async function recordReceiptForDispatch(ctx: SourceDeliveryStepContext, input: {
  taskId: string; dispatchId: string; outcome: TaskDispatchReceiptOutcome;
  error?: { code: string; message: string } | null; fallbackFinalText?: string | null; markFailedBeforeSend?: boolean;
}): Promise<void> {
  const snapshot = ctx.store.tasks.get(input.taskId);
  const snapshotDispatch = snapshot?.dispatches.find((item) => item.dispatchId === input.dispatchId);
  if (!snapshot || !snapshotDispatch || snapshotDispatch.sourceDelivery?.receipt) return;
  const { summary, deliveryText } = await buildAndPersistTaskReceipt({
    baseDirectory: ctx.store.directory, history: ctx.history, task: snapshot, dispatch: snapshotDispatch,
    outcome: input.outcome, error: input.error ?? null, fallbackFinalText: input.fallbackFinalText ?? null,
  });
  const key = bindingKey(input.taskId, input.dispatchId);
  await ctx.tasks.mutateTask(input.taskId, (liveTask) => {
    const liveDispatch = liveTask.dispatches.find((item) => item.dispatchId === input.dispatchId);
    if (!liveDispatch) return { changed: false, result: undefined };
    if (input.markFailedBeforeSend && liveDispatch.status === "queued") {
      liveDispatch.status = "failed_before_send"; liveDispatch.sentAt = null;
      if (input.error?.message) liveDispatch.error = input.error.message;
    }
    const prev: TaskDispatchSourceDelivery = liveDispatch.sourceDelivery ?? { state: "not_ready" };
    if (prev.receipt) return { changed: false, result: undefined };
    if (prev.state === "manual_only" || prev.state === "delivered") {
      liveDispatch.sourceDelivery = { ...prev, receipt: summary };
    } else if (liveTask.control === "human") {
      liveDispatch.sourceDelivery = { ...prev, state: "manual_only", manualReason: "child_human_control", receipt: summary };
    } else {
      ctx.deliveryTexts.set(key, deliveryText);
      liveDispatch.sourceDelivery = { ...prev, state: "pending", receipt: summary };
    }
    return { changed: true, result: undefined };
  }, "delivery_changed");
}

export async function advanceQueuedInitialDispatch(
  ctx: SourceDeliveryStepContext, task: TerminalTask, queued: TerminalTaskDispatch,
): Promise<void> {
  const createdAtMs = parseTimestampMs(queued.createdAt ?? task.createdAt, Date.now());
  const failStartup = (code: string, message: string) =>
    recordReceiptForDispatch(ctx, { taskId: task.taskId, dispatchId: queued.dispatchId, outcome: "startup_failed", error: { code, message }, markFailedBeforeSend: true });

  if (task.phase === "unavailable") { await failStartup("terminal_unavailable", task.error || "子终端不可用，未能启动 Agent"); return; }
  if (task.phase === "created") {
    const panel = task.panelId ? ctx.manager.getPanel(task.panelId) : null;
    if (!panel || panel.status !== "running") { await failStartup("panel_unavailable", "子终端面板不可用或已关闭"); return; }
    if (panel.terminalState?.state !== "shell_idle") {
      if (Date.now() - createdAtMs > SHELL_IDLE_STARTUP_TIMEOUT_MS) await failStartup("shell_startup_timeout", "新建子终端面板超过 15 秒未进入 shell_idle");
      return;
    }
    try {
      const started = await ctx.tasks.start(task.taskId, { expectedRevision: task.revision });
      if (started.phase === "unavailable" || (started.error && !started.launchOperationId)) {
        await failStartup("agent_launch_failed", started.error || "子终端 Agent 启动失败"); return;
      }
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "agent_start_error";
      if (code === "revision_conflict" || code === "agent_not_idle") {
        if (code === "agent_not_idle" && Date.now() - createdAtMs > SHELL_IDLE_STARTUP_TIMEOUT_MS) {
          await failStartup("shell_startup_timeout", "新建子终端面板超过 15 秒未进入 shell_idle");
        }
        return;
      }
      await failStartup(code, error instanceof Error ? error.message : String(error)); return;
    }
  }

  const latest = ctx.store.tasks.get(task.taskId);
  const latestQueued = latest?.dispatches.find((item) => item.dispatchId === queued.dispatchId);
  if (!latest || latest.control !== "supervisor" || !latestQueued || latestQueued.status !== "queued") return;
  if (latest.error && !latest.launchOperationId) { await failStartup("agent_launch_failed", latest.error); return; }
  const exitCode = await readPrepareExitCode(ctx, latest);
  if (exitCode !== null) { await failStartup("agent_process_exited", `子终端 Agent 启动进程提前退出（exitCode=${exitCode}）`); return; }

  const observation = await ctx.tasks.observe(latest.taskId);
  const observedTask = observation.task;
  if (observedTask.control !== "supervisor" || !observedTask.terminalSessionId || !ctx.manager.getSession(observedTask.terminalSessionId)) return;
  if (observedTask.phase === "unavailable" || observation.availability === "target_changed" || observation.availability === "terminal_unavailable") {
    await failStartup(observation.availability === "target_changed" ? "target_changed" : "terminal_unavailable",
      observation.error || observedTask.error || "子终端启动阶段不可用或会话目标变化");
    return;
  }
  if (observedTask.phase === "ready" && observation.availability === "available" && observation.terminalState?.state === "agent_idle") {
    const sent = await ctx.tasks.sendQueuedInitialDispatch(observedTask.taskId, latestQueued.dispatchId);
    if (sent.status === "dispatch_failed") {
      await recordReceiptForDispatch(ctx, {
        taskId: observedTask.taskId, dispatchId: latestQueued.dispatchId, outcome: "dispatch_failed",
        error: { code: "dispatch_failed", message: sent.error || "子终端首轮 0600 任务单写入失败，未自动重放" },
      });
    }
    return;
  }
  if (Date.now() - createdAtMs > BOOTSTRAP_HANDSHAKE_TIMEOUT_MS) {
    await failStartup("bootstrap_handshake_timeout", "子终端自创建起超过 120 秒仍未完成 RW_TASK_READY 握手");
  }
}

export async function advanceInFlightDispatch(
  ctx: SourceDeliveryStepContext, task: TerminalTask, dispatch: TerminalTaskDispatch,
): Promise<void> {
  const observation = await ctx.tasks.observe(task.taskId);
  const observedTask = observation.task;
  const observedDispatch = observedTask.dispatches.find((item) => item.dispatchId === dispatch.dispatchId);
  if (!observedDispatch || observedTask.control !== "supervisor" || !shouldStillCollectReceipt(observedTask, observedDispatch)) return;
  if (!observedTask.terminalSessionId || !ctx.manager.getSession(observedTask.terminalSessionId)) return;

  if (observedTask.interruptRequestedAt && (!observedDispatch.sentAt || observedTask.interruptRequestedAt >= observedDispatch.sentAt)) {
    await ctx.tasks.mutateTask(observedTask.taskId, (live) => {
      const d = live.dispatches.find((item) => item.dispatchId === observedDispatch.dispatchId);
      if (!d?.sourceDelivery || (d.sourceDelivery.state !== "not_ready" && d.sourceDelivery.state !== "pending")) return { changed: false, result: undefined };
      d.sourceDelivery = { ...d.sourceDelivery, state: "manual_only", manualReason: "interrupted_or_closed" };
      return { changed: true, result: undefined };
    }, "delivery_changed");
    return;
  }

  if (observedDispatch.status === "received" && observedDispatch.turnId) {
    const turn = observation.turns.find((item) => item.id === observedDispatch.turnId);
    if (turn && turn.completedAt && turn.itemsView === "full" && !observation.partial &&
        observation.terminalState?.state === "agent_idle" && turn.status !== "inProgress") {
      if (turn.status === "interrupted") {
        ctx.clearDispatchBinding(observedTask.taskId, observedDispatch.dispatchId);
        await ctx.tasks.mutateTask(observedTask.taskId, (live) => {
          const d = live.dispatches.find((item) => item.dispatchId === observedDispatch.dispatchId);
          if (!d?.sourceDelivery || d.sourceDelivery.state === "manual_only") return { changed: false, result: undefined };
          d.sourceDelivery = { ...d.sourceDelivery, state: "manual_only", manualReason: "interrupted_or_closed" };
          return { changed: true, result: undefined };
        }, "delivery_changed");
        return;
      }
      const assistantMsgs = turn.messages.filter((m) => m.role === "assistant" && m.text.trim().length > 0);
      const finalMsgs = assistantMsgs.filter((m) => m.phase === "final");
      const chosen = finalMsgs.length > 0 ? finalMsgs : assistantMsgs.length > 0 ? [assistantMsgs[assistantMsgs.length - 1]!] : [];
      const fallbackFinalText = chosen.map((m) => m.text.trim()).join("\n\n").trim() || null;
      await recordReceiptForDispatch(ctx, {
        taskId: observedTask.taskId, dispatchId: observedDispatch.dispatchId,
        outcome: turn.status === "completed" ? "completed" : "turn_failed",
        ...(turn.status !== "completed" ? { error: { code: `turn_${turn.status}`, message: `子任务轮次执行失败（turn.status=${turn.status}）` } } : {}),
        fallbackFinalText,
      });
      return;
    }
  }

  const exitCode = await readPrepareExitCode(ctx, observedTask);
  if (exitCode !== null) {
    await recordReceiptForDispatch(ctx, {
      taskId: observedTask.taskId, dispatchId: observedDispatch.dispatchId, outcome: "execution_failed",
      error: { code: "agent_process_exited", message: `子任务 Agent 在轮次收口前退出（exitCode=${exitCode}）` },
    });
    return;
  }
  if (observedTask.phase === "unavailable" || observation.availability === "target_changed" || observation.availability === "terminal_unavailable" ||
      (observedTask.phase === "ready" && observation.terminalState?.state === "shell_idle")) {
    await recordReceiptForDispatch(ctx, {
      taskId: observedTask.taskId, dispatchId: observedDispatch.dispatchId, outcome: "execution_failed",
      error: { code: "agent_execution_exited", message: observation.error || "子任务 Agent 在轮次收口前意外退出回落 shell 或身份变化" },
    });
    return;
  }
  const childState = observation.terminalState?.state;
  const sentAtMs = parseTimestampMs(observedDispatch.sentAt, Date.now());
  if (observedDispatch.status === "written" && Date.now() - sentAtMs > WRITTEN_CORRELATION_TIMEOUT_MS &&
      childState !== "agent_running" && childState !== "agent_starting") {
    await recordReceiptForDispatch(ctx, {
      taskId: observedTask.taskId, dispatchId: observedDispatch.dispatchId, outcome: "execution_failed",
      error: { code: "turn_not_correlated", message: "派发写入超过 60 秒仍未匹配到原生对话轮次且子终端不在运行中" },
    });
  }
}

async function markDispatchManual(ctx: SourceDeliveryStepContext, taskId: string, dispatchId: string, manualReason: TaskSourceDeliveryManualReason, clearAttempt = false): Promise<void> {
  ctx.clearDispatchBinding(taskId, dispatchId);
  await ctx.tasks.mutateTask(taskId, (live) => {
    const d = live.dispatches.find((item) => item.dispatchId === dispatchId);
    if (!d?.sourceDelivery || d.sourceDelivery.state === "manual_only") return { changed: false, result: undefined };
    d.sourceDelivery = { ...d.sourceDelivery, state: "manual_only", manualReason, ...(clearAttempt ? { attemptedAt: null } : {}) };
    return { changed: true, result: undefined };
  }, "delivery_changed");
}

export async function deliverPendingReceipt(
  ctx: SourceDeliveryStepContext, task: TerminalTask, dispatch: TerminalTaskDispatch,
): Promise<void> {
  const key = bindingKey(task.taskId, dispatch.dispatchId);
  const parentId = task.sourceTerminalSessionId;
  const parentSession = parentId ? ctx.manager.getSession(parentId) : null;
  if (!parentSession) { await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, "parent_deleted"); return; }
  if (dispatch.sourceDelivery?.attemptedAt) { await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, "delivery_unknown"); return; }
  const reply = ctx.bindings.get(key);
  if (!reply) { await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, "parent_target_changed"); return; }

  const reasonForNonReady = (status: "human" | "changed"): TaskSourceDeliveryManualReason =>
    status === "human" ? "parent_had_input" : !ctx.manager.getSession(parentId!) ? "parent_deleted" : "parent_target_changed";

  const preStatus = reply.status();
  if (preStatus === "busy" || preStatus === "draft_active") return;
  if (preStatus !== "ready") { await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, reasonForNonReady(preStatus)); return; }

  let release: (() => Promise<void>) | undefined;
  try { release = reply.acquire(); }
  catch (error) { if (error instanceof TerminalInputBusyError) return; throw error; }

  try {
    const rechecked = reply.status();
    if (rechecked === "busy" || rechecked === "draft_active") return;
    if (rechecked !== "ready") { await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, reasonForNonReady(rechecked)); return; }

    const writingCheck = await ctx.tasks.mutateTask<{ ok: boolean; receipt: TaskDispatchReceiptSummary | null }>(task.taskId, (live) => {
      const d = live.dispatches.find((item) => item.dispatchId === dispatch.dispatchId);
      if (live.control !== "supervisor" || !d?.sourceDelivery || d.sourceDelivery.state !== "pending") return { changed: false, result: { ok: false, receipt: null } };
      d.sourceDelivery = { ...d.sourceDelivery, state: "writing", attemptedAt: new Date().toISOString() };
      return { changed: true, result: { ok: true, receipt: d.sourceDelivery.receipt ?? null } };
    }, "delivery_changed");
    if (!writingCheck?.ok) return;

    const receipt = writingCheck.receipt ?? dispatch.sourceDelivery?.receipt ?? null;
    const text = ctx.deliveryTexts.get(key) ?? (receipt ? formatTaskResultDeliveryText({
      task, dispatchId: dispatch.dispatchId, summary: receipt,
      fullTurnActions: { editedFiles: receipt.actions.editedFiles, readFiles: [], commands: receipt.actions.commands },
    }) : null);
    if (!text) { await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, "delivery_unknown"); return; }

    try {
      const writeOutcome = await writeToSourceConversation({
        manager: ctx.manager, options: ctx.options, session: parentSession,
        text, deliveryId: `task-result:${task.taskId}:${dispatch.dispatchId}`, reply,
      });
      if (writeOutcome.outcome === "aborted_before_write") {
        if (writeOutcome.reason === "busy" || writeOutcome.reason === "draft_active") {
          await ctx.tasks.mutateTask(task.taskId, (live) => {
            const d = live.dispatches.find((item) => item.dispatchId === dispatch.dispatchId);
            if (!d?.sourceDelivery || d.sourceDelivery.state !== "writing") return { changed: false, result: undefined };
            d.sourceDelivery = { ...d.sourceDelivery, state: "pending", attemptedAt: null };
            return { changed: true, result: undefined };
          }, "delivery_changed");
          return;
        }
        await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, reasonForNonReady(writeOutcome.reason), true);
        return;
      }
      ctx.clearDispatchBinding(task.taskId, dispatch.dispatchId);
      await ctx.tasks.mutateTask(task.taskId, (live) => {
        const d = live.dispatches.find((item) => item.dispatchId === dispatch.dispatchId);
        if (!d?.sourceDelivery) return { changed: false, result: undefined };
        d.sourceDelivery = { ...d.sourceDelivery, state: "delivered", manualReason: null, deliveredAt: new Date().toISOString() };
        return { changed: true, result: undefined };
      }, "delivery_changed");
    } catch {
      await markDispatchManual(ctx, task.taskId, dispatch.dispatchId, "delivery_unknown");
    }
  } finally { await release(); }
}
