import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { TRAJECTORY_SPAN_ID_PREFIX } from "@runweave/shared/trajectory";
import {
  readTerminalTaskMaxActivePerSource,
  settingText,
} from "@runweave/config-node";
import { buildAgyProcessEnvironment } from "@runweave/config-node/agy";
import type {
  ActiveSubtaskSummary,
  CreateTerminalTaskRequest,
  ReviewTerminalTaskRequest,
  TaskDispatchSourceDelivery,
  TerminalTask,
  TerminalTaskObservation,
  TerminalTaskProvider,
  TerminalTaskReplyLocator,
} from "@runweave/shared/terminal/task";
import { AgentProfileResolutionError, type AgentProfilesService } from "../../agent-profiles/service";
import { resolveProviderBinary } from "../../evolution/providers/launch";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { resolveEffectiveTerminalState } from "../application/terminal-state-projection";
import {
  buildProviderModelArgs,
  prepareAgyControlledLaunch,
  prepareCodexReviewerLaunch,
} from "../code-review/hooks";
import { CodeReviewError } from "../code-review/store";
import type { TerminalSessionManager } from "../manager/manager";
import { resolveTerminalExecutable } from "../runtime/default-shell";
import { resolveTmuxTarget } from "../runtime/launcher";
import type { TerminalStateService } from "../state/terminal-state-service";
import {
  bindSourceReply,
  type BoundSourceReply,
  readSourceBinding,
  SourceReplyBindError,
} from "../source-reply";
import { resolveExecutableFromPath } from "../tmux/internals";
import { conflict, TerminalTaskError } from "./contracts";
import type { TerminalTaskStore } from "./store";

export async function resolveTaskExecutionSelection(
  agentProfiles: AgentProfilesService | undefined,
  input: {
    profileId?: string | null;
    provider?: TerminalTaskProvider | null;
    model?: string | null;
    reasoningEffort?: string | null;
  },
) {
  if (
    input.provider !== undefined &&
    input.provider !== null &&
    input.provider !== "codex" &&
    input.provider !== "agy"
  ) {
    throw new TerminalTaskError(
      400,
      "invalid_provider",
      `Unsupported task provider: ${String(input.provider)}`,
    );
  }
  if (!agentProfiles) {
    if (input.profileId) {
      throw new TerminalTaskError(
        400,
        "profile_not_found",
        `未找到指定的 Agent 预设：${input.profileId}`,
      );
    }
    return {
      provider: (input.provider ?? "codex") as TerminalTaskProvider,
      profileId: null,
      model: input.model?.trim() || null,
      reasoningEffort: input.reasoningEffort?.trim() || null,
    };
  }
  try {
    return await agentProfiles.resolveExecutionSelection(input);
  } catch (error) {
    if (error instanceof AgentProfileResolutionError) {
      throw new TerminalTaskError(error.status, error.code, error.message);
    }
    throw error;
  }
}

export async function syncSubtaskDepthSessionEnv(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  sessionId: string,
  deliverToSource: boolean,
): Promise<void> {
  const session = options.tmuxService ? manager.getSession(sessionId) : null;
  if (!session || session.runtimeKind !== "tmux" || !options.tmuxService) return;
  await options.tmuxService
    .syncSessionEnvironment(resolveTmuxTarget(session, options.tmuxService), {
      RUNWEAVE_SUBTASK_DEPTH: deliverToSource ? "1" : undefined,
    })
    .catch(() => undefined);
}

export async function resolveSubtaskTrajectoryLaunch(input: {
  manager: TerminalSessionManager;
  sourceTerminalSessionId?: string;
  ptyLaunch?: { env?: NodeJS.ProcessEnv };
  trajectoryContext?: { trajectoryId?: string; parentSpanId?: string };
  provider: TerminalTaskProvider;
  deliverToSource: boolean;
}) {
  const trajectoryId =
    input.trajectoryContext?.trajectoryId?.trim() ||
    input.ptyLaunch?.env?.RUNWEAVE_TRAJECTORY_ID?.trim() ||
    (input.sourceTerminalSessionId
      ? await input.manager.ensureSessionTrajectoryId(input.sourceTerminalSessionId)
      : undefined);
  const parentSpanId =
    input.trajectoryContext?.parentSpanId?.trim() ||
    input.ptyLaunch?.env?.RUNWEAVE_PARENT_SPAN_ID?.trim() ||
    (trajectoryId ? `${TRAJECTORY_SPAN_ID_PREFIX}${randomUUID()}` : undefined);
  const baseLaunchEnv = buildPtyLaunchEnvOverrides(
    input.ptyLaunch,
    input.provider,
    input.deliverToSource,
  );
  const launchEnv =
    trajectoryId || parentSpanId
      ? {
          ...(baseLaunchEnv ?? {}),
          ...(trajectoryId ? { RUNWEAVE_TRAJECTORY_ID: trajectoryId } : {}),
          ...(parentSpanId ? { RUNWEAVE_PARENT_SPAN_ID: parentSpanId } : {}),
        }
      : baseLaunchEnv;
  return { trajectoryId, parentSpanId, launchEnv };
}

export function buildPtyLaunchEnvOverrides(
  ptyLaunch: { env?: NodeJS.ProcessEnv } | undefined,
  provider: TerminalTaskProvider,
  deliverToSource = false,
): Record<string, string | undefined> | undefined {
  if (!ptyLaunch && !deliverToSource) return undefined;
  const baseEnv: NodeJS.ProcessEnv | undefined = ptyLaunch?.env
    ? {
        ...ptyLaunch.env,
        ...(deliverToSource ? { RUNWEAVE_SUBTASK_DEPTH: "1" } : {}),
      }
    : deliverToSource
      ? { RUNWEAVE_SUBTASK_DEPTH: "1" }
      : undefined;
  const effective =
    provider === "agy" && ptyLaunch
      ? buildAgyProcessEnvironment(baseEnv)
      : baseEnv;
  if (!effective) return undefined;
  const overrides: Record<string, string | undefined> =
    provider === "agy" && ptyLaunch
      ? {
          SSH_CONNECTION: effective.SSH_CONNECTION,
          SSH_CLIENT: effective.SSH_CLIENT,
          SSH_TTY: effective.SSH_TTY,
        }
      : {};
  for (const [key, value] of Object.entries(effective)) {
    overrides[key] = value;
  }
  return overrides;
}

export function isDeliverToSourceChild(
  store: TerminalTaskStore,
  terminalSessionId: string,
): boolean {
  for (const task of store.tasks.values()) {
    if (
      task.deliverToSource === true &&
      task.terminalSessionId === terminalSessionId
    ) {
      return true;
    }
  }
  return false;
}

export function hasActiveDeliverToSourceChildren(
  store: TerminalTaskStore,
  manager: TerminalSessionManager,
  terminalStateService: TerminalStateService | undefined,
  sourceTerminalSessionId: string,
): boolean {
  for (const task of store.tasks.values()) {
    if (
      task.deliverToSource !== true ||
      task.sourceTerminalSessionId !== sourceTerminalSessionId
    ) {
      continue;
    }
    const session = task.terminalSessionId
      ? manager.getSession(task.terminalSessionId)
      : null;
    if (!session) continue;
    if (task.dispatches.some((d) => d.sourceDelivery?.state === "not_ready")) {
      return true;
    }
    const state = resolveEffectiveTerminalState(
      manager,
      terminalStateService,
      session,
    )?.state;
    if (state === "agent_starting" || state === "agent_running") {
      return true;
    }
  }
  return false;
}

export function markTaskDispatchesManualOnly(
  task: TerminalTask,
  manualReason: NonNullable<TaskDispatchSourceDelivery["manualReason"]>,
): boolean {
  let changed = false;
  for (const dispatch of task.dispatches) {
    if (
      dispatch.sourceDelivery &&
      (dispatch.sourceDelivery.state === "not_ready" ||
        dispatch.sourceDelivery.state === "pending")
    ) {
      dispatch.sourceDelivery = {
        ...dispatch.sourceDelivery,
        state: "manual_only",
        manualReason,
      };
      changed = true;
    }
  }
  return changed;
}

export function bindParentReplyForTask(input: {
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  sourceTerminalSessionId: string;
  replyTo?: TerminalTaskReplyLocator;
  hasHumanControl: () => boolean;
}): BoundSourceReply {
  const parentSession = input.manager.getSession(input.sourceTerminalSessionId);
  if (!parentSession || parentSession.status !== "running") {
    throw new TerminalTaskError(
      404,
      "source_terminal_unavailable",
      "来源父终端不存在或已退出",
    );
  }
  let source;
  try {
    source = readSourceBinding(input.manager, input.sourceTerminalSessionId);
  } catch (error) {
    throw new TerminalTaskError(
      400,
      "source_workspace_unavailable",
      error instanceof Error ? error.message : String(error),
    );
  }
  try {
    return bindSourceReply(
      input.manager,
      input.options,
      source,
      input.replyTo ?? {},
      input.hasHumanControl,
      { draftCheckMode: "post_bind_when_running" },
    );
  } catch (error) {
    if (error instanceof SourceReplyBindError) {
      throw new TerminalTaskError(error.status, error.code, error.message);
    }
    throw error;
  }
}

export function validateCreateSubtaskRequest(request: CreateTerminalTaskRequest): void {
  const deliverToSource = request.deliverToSource === true;
  if (deliverToSource) {
    if (!request.sourceTerminalSessionId?.trim()) {
      throw new TerminalTaskError(
        400,
        "invalid_request",
        "deliverToSource requires sourceTerminalSessionId",
      );
    }
    if (
      !request.initialDispatch ||
      !request.initialDispatch.dispatchId?.trim() ||
      typeof request.initialDispatch.text !== "string" ||
      request.initialDispatch.text.length < 1 ||
      request.initialDispatch.text.length > 64_000 ||
      !request.initialDispatch.text.trim()
    ) {
      throw new TerminalTaskError(
        400,
        "invalid_request",
        "deliverToSource requires initialDispatch with dispatchId and non-empty text (1..64000 chars)",
      );
    }
  } else if (request.initialDispatch !== undefined) {
    throw new TerminalTaskError(
      400,
      "invalid_request",
      "initialDispatch is only supported when deliverToSource is true",
    );
  }
}

export function assertSubtaskConcurrencyQuota(
  store: TerminalTaskStore,
  manager: TerminalSessionManager,
  sourceTerminalSessionId: string,
): void {
  const maxActive = readTerminalTaskMaxActivePerSource();
  const activeSubtasks: ActiveSubtaskSummary[] = [...store.tasks.values()]
    .filter(
      (item) =>
        item.deliverToSource === true &&
        item.sourceTerminalSessionId === sourceTerminalSessionId &&
        Boolean(
          item.terminalSessionId && manager.getSession(item.terminalSessionId),
        ),
    )
    .map((item) => ({
      taskId: item.taskId,
      terminalSessionId: item.terminalSessionId,
      phase: item.phase,
      control: item.control,
      goal: item.goal,
      createdAt: item.createdAt,
    }));
  if (activeSubtasks.length >= maxActive) {
    const activeListText = activeSubtasks
      .map((item) => `${item.taskId}(${item.terminalSessionId})`)
      .join(", ");
    conflict(
      "max_active_subtasks_exceeded",
      `当前父终端存活子任务数已达上限 ${maxActive}（当前占坑：${activeListText}）；请先用 rw terminal delete 清理已完结或已失败的子终端释放名额`,
      {
        maxActivePerSource: maxActive,
        activeTasks: activeSubtasks,
      },
    );
  }
}

export async function resolveControlledSubtaskLaunchSpec(
  task: TerminalTask,
  provider: TerminalTaskProvider,
): Promise<{ command: string; args: string[] } | undefined> {
  if (provider === "agy") {
    try {
      const preparedAgy = await prepareAgyControlledLaunch({
        cwd: task.cwd,
        model: task.model ?? null,
        reasoningEffort: task.reasoningEffort ?? null,
      });
      return { command: preparedAgy.command, args: preparedAgy.args };
    } catch (error) {
      if (error instanceof CodeReviewError) {
        throw new TerminalTaskError(error.status, error.code, error.message);
      }
      throw error;
    }
  }

  if (task.deliverToSource === true) {
    const binary = settingText("agents.codex.binary")?.trim() || "codex";
    const resolved =
      process.platform === "win32"
        ? resolveTerminalExecutable(
            resolveProviderBinary("codex", binary, process.env),
          )
        : resolveExecutableFromPath(binary, process.env);
    if (
      !resolved ||
      !/[\\/]/.test(resolved) ||
      (process.platform === "win32" && !/\.exe$/i.test(resolved))
    ) {
      throw new TerminalTaskError(
        503,
        "agent_binary_unavailable",
        `无法解析子任务 Codex 可执行文件：${binary}`,
      );
    }
    const normalizedCwd = path.resolve(task.cwd);
    const resolvedCwd = await realpath(task.cwd).catch(() => normalizedCwd);
    const trustedEntries = [...new Set([resolvedCwd, normalizedCwd])]
      .map((dir) => `${JSON.stringify(dir)}={trust_level="trusted"}`)
      .join(", ");
    const inMemoryWorkspaceTrustArgs = [
      "--no-daemon",
      "-c",
      'tui.resume_cwd="current"',
      "-c",
      `projects={${trustedEntries}}`,
    ];
    try {
      const controlledCodex = await prepareCodexReviewerLaunch({
        cwd: task.cwd,
        model: task.model ?? null,
        reasoningEffort: task.reasoningEffort ?? null,
      });
      return {
        command: controlledCodex.command,
        args: [...controlledCodex.args, ...inMemoryWorkspaceTrustArgs],
      };
    } catch {
      return {
        command: path.resolve(task.cwd, resolved),
        args: [
          "--sandbox",
          "danger-full-access",
          "--ask-for-approval",
          "never",
          ...buildProviderModelArgs(
            "codex",
            task.model ?? null,
            task.reasoningEffort ?? null,
          ),
          ...inMemoryWorkspaceTrustArgs,
        ],
      };
    }
  }

  const configuredBinary = settingText("agents.codex.binary")?.trim();
  if (configuredBinary || task.model || task.reasoningEffort) {
    return {
      command: configuredBinary || "codex",
      args: buildProviderModelArgs(
        "codex",
        task.model ?? null,
        task.reasoningEffort ?? null,
      ),
    };
  }
  return undefined;
}

export function matchesExistingTaskCreation(
  existing: TerminalTask,
  request: CreateTerminalTaskRequest,
  selection: {
    provider: TerminalTaskProvider;
    profileId: string | null;
    model: string | null;
    reasoningEffort: string | null;
  },
): boolean {
  const deliverToSource = request.deliverToSource === true;
  const existingProvider: TerminalTaskProvider =
    existing.provider === "agy" ? "agy" : "codex";
  return (
    existing.projectId === request.projectId &&
    existing.cwd === request.cwd &&
    existing.goal === request.goal &&
    existing.sourceTerminalSessionId === request.sourceTerminalSessionId &&
    Boolean(existing.deliverToSource) === deliverToSource &&
    existingProvider === selection.provider &&
    (existing.profileId ?? null) === selection.profileId &&
    (existing.model ?? null) === selection.model &&
    (existing.reasoningEffort ?? null) === selection.reasoningEffort &&
    (!deliverToSource ||
      (existing.dispatches[0]?.dispatchId ===
        request.initialDispatch?.dispatchId &&
        existing.dispatches[0]?.text === request.initialDispatch?.text))
  );
}

export function prepareRoundSourceDelivery(input: {
  task: TerminalTask;
  manager: TerminalSessionManager;
  options: TerminalSessionCreationOptions;
  replyTo?: TerminalTaskReplyLocator;
  hasHumanControl: () => boolean;
}): {
  boundReply?: BoundSourceReply;
  sourceDelivery: TaskDispatchSourceDelivery;
} {
  const { task, manager, options, replyTo, hasHumanControl } = input;
  if (!task.sourceTerminalSessionId) {
    return {
      sourceDelivery: {
        state: "manual_only",
        manualReason: "parent_target_changed",
      },
    };
  }
  if (!manager.getSession(task.sourceTerminalSessionId)) {
    return {
      sourceDelivery: { state: "manual_only", manualReason: "parent_deleted" },
    };
  }
  const locator =
    replyTo ??
    (task.sourceReplyTarget?.panelId
      ? { panelId: task.sourceReplyTarget.panelId }
      : {});
  try {
    const boundReply = bindParentReplyForTask({
      manager,
      options,
      sourceTerminalSessionId: task.sourceTerminalSessionId,
      replyTo: locator,
      hasHumanControl,
    });
    task.sourceReplyTarget = boundReply.target;
    const replyState = boundReply.status();
    return {
      boundReply,
      sourceDelivery:
        replyState === "ready" || replyState === "busy" || replyState === "draft_active"
          ? { state: "not_ready" }
          : {
              state: "manual_only",
              manualReason:
                replyState === "human"
                  ? "parent_had_input"
                  : "parent_target_changed",
            },
    };
  } catch {
    return {
      sourceDelivery: {
        state: "manual_only",
        manualReason: "parent_target_changed",
      },
    };
  }
}

export function applyTaskReviewDecision(
  task: TerminalTask,
  observation: TerminalTaskObservation,
  request: ReviewTerminalTaskRequest,
): boolean {
  const { expectedRevision: _expectedRevision, ...review } = request;
  void _expectedRevision;
  const dispatch = task.dispatches.find((item) => item.dispatchId === review.dispatchId);
  if (
    observation.availability !== "available" ||
    observation.terminalState?.state !== "agent_idle" ||
    !dispatch?.turnId ||
    !dispatch.turnStatus ||
    dispatch.turnStatus === "inProgress"
  ) {
    conflict("result_not_settled", "An idle Agent and matching native terminal turn are required before review");
  }
  if (
    review.outcome === "accepted" &&
    (dispatch.turnStatus !== "completed" || review.evidence.length === 0)
  ) {
    conflict("evidence_required", "Acceptance requires a completed turn and independently checked evidence references");
  }
  task.reviews.push({ ...review, createdAt: new Date().toISOString() });
  return true;
}
