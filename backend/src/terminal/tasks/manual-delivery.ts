import type {
  DeliverTaskDispatchNowRequest,
  DeliverTaskDispatchNowResponse,
  TerminalTask,
} from "@runweave/shared/terminal/task";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { sendInputToSession } from "../application/input-dispatcher";
import { buildPaneTarget } from "../application/panel-common";
import { resolveEffectiveTerminalState } from "../application/terminal-state-projection";
import type { TerminalSessionManager } from "../manager/manager";
import { readCodexContext } from "../runtime/codex-context";
import {
  beginSupervisorDelivery,
  TerminalInputBusyError,
} from "../runtime/input-admission";
import { TerminalTaskError } from "./contracts";
import type { TerminalTaskIdleRecycler } from "./idle-recycle";
import { readPersistedTaskReceipt } from "./receipt-reader";
import type { TerminalTaskService } from "./service";
import type { TerminalTaskStore } from "./store";

export interface ManualDeliveryDeps {
  store: TerminalTaskStore;
  tasks: TerminalTaskService;
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  idleRecycler: TerminalTaskIdleRecycler;
  clearDispatchBinding: (taskId: string, dispatchId: string) => void;
}

function isParentPanelBusy(
  deps: ManualDeliveryDeps,
  parentSession: NonNullable<ReturnType<TerminalSessionManager["getSession"]>>,
  panel: ReturnType<TerminalSessionManager["getPanel"]> | undefined,
): boolean {
  const state = panel
    ? (panel.terminalState?.state ??
        resolveEffectiveTerminalState(
          deps.manager,
          deps.options.terminalStateService,
          parentSession,
        )?.state)
    : resolveEffectiveTerminalState(
        deps.manager,
        deps.options.terminalStateService,
        parentSession,
      )?.state;
  if (state === "agent_running" || state === "agent_starting") {
    return true;
  }
  if (panel) {
    const codexCtx = readCodexContext(panel);
    if (codexCtx.managed && codexCtx.context?.displayedRunning === true) {
      return true;
    }
  }
  return false;
}

function resolveManualParentTarget(
  deps: ManualDeliveryDeps,
  parentSession: NonNullable<ReturnType<TerminalSessionManager["getSession"]>>,
  task: TerminalTask,
  request: DeliverTaskDispatchNowRequest,
) {
  if (parentSession.runtimeKind === "tmux") {
    if (!deps.options.tmuxService) {
      throw new TerminalTaskError(409, "parent_unavailable", "父终端 tmux 服务不可用");
    }
    const runningPanels = deps.manager
      .listPanels(parentSession.id)
      .filter((p) => p.status === "running");
    const explicitPanelId = request.replyTo?.panelId;
    const explicitPaneId = request.replyTo?.tmuxPaneId;
    let panel = explicitPanelId
      ? runningPanels.find((p) => p.id === explicitPanelId)
      : explicitPaneId
        ? runningPanels.find((p) => p.tmuxPaneId === explicitPaneId)
        : undefined;
    if ((explicitPanelId || explicitPaneId) && !panel) {
      throw new TerminalTaskError(409, "parent_unavailable", "指定的父终端面板不存在或已关闭");
    }
    if (!panel) {
      const storedPanelId = task.sourceReplyTarget?.panelId;
      panel =
        (storedPanelId
          ? runningPanels.find((p) => p.id === storedPanelId)
          : undefined) ??
        runningPanels.find(
          (p) =>
            p.id ===
            deps.manager.getPanelWorkspace(parentSession.id)?.activePanelId,
        ) ??
        (runningPanels.length === 1 ? runningPanels[0] : undefined);
    }
    if (!panel) {
      throw new TerminalTaskError(409, "parent_unavailable", "父终端没有可用的运行中面板");
    }
    return {
      panel,
      pane: buildPaneTarget(parentSession, deps.options.tmuxService, panel),
    };
  }

  if (!deps.options.runtimeRegistry?.getSessionRuntime(parentSession.id)) {
    throw new TerminalTaskError(409, "parent_unavailable", "父终端运行时不可用");
  }
  return { panel: undefined, pane: undefined };
}

export async function executeDeliverDispatchNow(
  deps: ManualDeliveryDeps,
  taskId: string,
  dispatchId: string,
  request: DeliverTaskDispatchNowRequest,
): Promise<DeliverTaskDispatchNowResponse> {
  const task = deps.store.tasks.get(taskId);
  if (!task) {
    throw new TerminalTaskError(404, "task_not_found", "Terminal task not found");
  }
  const dispatch = task.dispatches.find((item) => item.dispatchId === dispatchId);
  if (!dispatch) {
    throw new TerminalTaskError(404, "dispatch_not_found", "Task dispatch not found");
  }
  const delivery = dispatch.sourceDelivery;
  if (delivery?.state === "delivered") {
    throw new TerminalTaskError(409, "already_delivered", "该派发回执已送达父终端");
  }
  if (delivery?.state === "writing") {
    throw new TerminalTaskError(409, "delivery_in_progress", "该派发回执正在送入父终端，请稍候");
  }
  if (!delivery || delivery.state === "not_ready" || !delivery.receipt) {
    throw new TerminalTaskError(409, "receipt_not_ready", "该派发尚未生成可送入的回执");
  }

  const parentId = task.sourceTerminalSessionId;
  const parentSession = parentId ? deps.manager.getSession(parentId) : null;
  if (!parentId || !parentSession || parentSession.status !== "running") {
    throw new TerminalTaskError(409, "parent_unavailable", "来源父终端已关闭或不可用");
  }

  if (
    delivery.state === "manual_only" &&
    delivery.manualReason === "delivery_unknown" &&
    request.confirmPotentialDuplicate !== true
  ) {
    throw new TerminalTaskError(
      409,
      "duplicate_delivery_confirmation_required",
      "上次投递结果不确定，再次送入可能导致重复注入；请确认后重试",
    );
  }

  const { panel, pane } = resolveManualParentTarget(deps, parentSession, task, request);
  if (isParentPanelBusy(deps, parentSession, panel)) {
    throw new TerminalTaskError(409, "parent_busy", "父终端正在运行中，请等待空闲后再立即送入");
  }

  let release: (() => Promise<void>) | undefined;
  try {
    release = beginSupervisorDelivery(parentSession);
  } catch (error) {
    if (error instanceof TerminalInputBusyError) {
      throw new TerminalTaskError(409, "parent_busy", "父终端正在处理输入，请稍后再试");
    }
    throw error;
  }

  try {
    if (
      deps.manager.getSession(parentId) !== parentSession ||
      parentSession.status !== "running"
    ) {
      throw new TerminalTaskError(409, "parent_unavailable", "来源父终端已关闭或不可用");
    }
    if (isParentPanelBusy(deps, parentSession, panel)) {
      throw new TerminalTaskError(409, "parent_busy", "父终端正在运行中，请等待空闲后再立即送入");
    }

    const detail = await readPersistedTaskReceipt(deps.store.directory, task, dispatch);
    const writingResult = await deps.tasks.mutateTask<{ ok: boolean }>(
      taskId,
      (live) => {
        const liveDispatch = live.dispatches.find((item) => item.dispatchId === dispatchId);
        const liveDelivery = liveDispatch?.sourceDelivery;
        if (
          !liveDispatch ||
          !liveDelivery ||
          liveDelivery.state === "delivered" ||
          liveDelivery.state === "writing" ||
          liveDelivery.state === "not_ready" ||
          !liveDelivery.receipt
        ) {
          return { changed: false, result: { ok: false } };
        }
        liveDispatch.sourceDelivery = {
          ...liveDelivery,
          state: "writing",
          attemptedAt: new Date().toISOString(),
        };
        return { changed: true, result: { ok: true } };
      },
      "delivery_changed",
    );
    if (!writingResult?.ok) {
      throw new TerminalTaskError(409, "delivery_in_progress", "该派发状态已变更，请刷新后重试");
    }

    try {
      await sendInputToSession(
        deps.manager,
        {
          ...deps.options,
          supervisorInput: true,
          validateSupervisorTarget: () => {
            if (
              deps.manager.getSession(parentId) !== parentSession ||
              parentSession.status !== "running"
            ) {
              throw new Error("Parent terminal became unavailable");
            }
            if (isParentPanelBusy(deps, parentSession, panel)) {
              throw new Error("Parent terminal became busy");
            }
          },
        },
        parentSession,
        detail.deliveryText,
        "prompt_paste",
        `task-result-manual:${task.taskId}:${dispatch.dispatchId}:${Date.now()}`,
        pane,
      );
    } catch (error) {
      deps.clearDispatchBinding(task.taskId, dispatch.dispatchId);
      await deps.tasks.mutateTask(
        taskId,
        (live) => {
          const liveDispatch = live.dispatches.find((item) => item.dispatchId === dispatchId);
          if (!liveDispatch?.sourceDelivery) return { changed: false, result: undefined };
          liveDispatch.sourceDelivery = {
            ...liveDispatch.sourceDelivery,
            state: "manual_only",
            manualReason: "delivery_unknown",
          };
          return { changed: true, result: undefined };
        },
        "delivery_changed",
      );
      throw new TerminalTaskError(
        502,
        "delivery_failed",
        error instanceof Error
          ? `回执写入父终端失败：${error.message}`
          : "回执写入父终端失败",
      );
    }

    deps.clearDispatchBinding(task.taskId, dispatch.dispatchId);
    await deps.tasks.mutateTask(
      taskId,
      (live) => {
        const liveDispatch = live.dispatches.find((item) => item.dispatchId === dispatchId);
        if (!liveDispatch?.sourceDelivery) return { changed: false, result: undefined };
        liveDispatch.sourceDelivery = {
          ...liveDispatch.sourceDelivery,
          state: "delivered",
          manualReason: null,
          deliveredAt: new Date().toISOString(),
        };
        return { changed: true, result: undefined };
      },
      "delivery_changed",
    );

    const updatedRaw = deps.store.tasks.get(taskId);
    if (updatedRaw) {
      deps.idleRecycler.syncForTask(updatedRaw);
    }
    const projectedTask = deps.tasks.getProjectedTask(taskId);
    const projectedDispatch = projectedTask?.dispatches.find(
      (item) => item.dispatchId === dispatchId,
    );
    if (!projectedTask || !projectedDispatch) {
      throw new TerminalTaskError(404, "task_not_found", "Terminal task not found");
    }
    return { task: projectedTask, dispatch: projectedDispatch };
  } finally {
    await release();
  }
}
