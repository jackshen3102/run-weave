import type {
  ScheduledFallbackExecution,
  ScheduledRun,
  ScheduledTaskProvider,
} from "@runweave/shared/scheduled-tasks";
import { logger } from "../logging/index";
import {
  buildScheduledFallbackPrompt,
  shouldTriggerScheduledFallback,
  type ResolvedScheduledFallbackTarget,
} from "./fallback";
import { previousBlockerPrompt } from "./previous-blocker";
import {
  isDetachedOnShutdownError,
  type ScheduledProviderAdapter,
  type ScheduledProviderRequest,
  type ScheduledProviderResult,
} from "./providers/types";
import type { ScheduledTaskStore } from "./storage/store";

export interface FallbackExecutionOutcome {
  result: ScheduledProviderResult;
  switchedViaFallback: boolean;
  finalProviderId: ScheduledTaskProvider;
  fallbackExecution: ScheduledFallbackExecution | null | undefined;
}

export async function executeProviderWithFallback(params: {
  initial: ScheduledRun;
  previous: ScheduledRun | null;
  provider: ScheduledProviderAdapter | undefined;
  activeProviderId: ScheduledTaskProvider;
  alreadyFellBack: boolean;
  reattached: boolean;
  resuming: boolean;
  cwd: string;
  request: ScheduledProviderRequest;
  executionStarted: number;
  remainingMs: number;
  persistedOutputBytes: number;
  maxOutputBytes: number;
  ownerId: string;
  store: ScheduledTaskStore;
  getCapturedOutput: () => { tail: string; emittedBytes: number; sawThread: boolean };
  resolveFallbackAdapter: (
    config: ScheduledRun["snapshot"],
  ) => {
    target: ResolvedScheduledFallbackTarget;
    adapter: ScheduledProviderAdapter;
  } | null;
  onFallbackActivated: (fb: ScheduledFallbackExecution) => void;
}): Promise<FallbackExecutionOutcome> {
  const {
    initial,
    previous,
    provider,
    activeProviderId,
    alreadyFellBack,
    reattached,
    resuming,
    cwd,
    request,
    executionStarted,
    remainingMs,
    persistedOutputBytes,
    maxOutputBytes,
    ownerId,
    store,
  } = params;

  try {
    if (!provider) throw new Error("provider_unavailable");
    const result = reattached
      ? await (async () => {
          if (!initial.executionLease || !provider.reattach) {
            throw new Error("interrupted");
          }
          return await provider.reattach(request, initial.executionLease);
        })()
      : await provider.run(request);
    return {
      result,
      switchedViaFallback: false,
      finalProviderId: activeProviderId,
      fallbackExecution: initial.fallbackExecution,
    };
  } catch (primaryError) {
    if (
      isDetachedOnShutdownError(primaryError) ||
      (primaryError instanceof Error &&
        primaryError.message === "provider_stop_unconfirmed")
    ) {
      throw primaryError;
    }

    const primaryCode = request.signal.aborted
      ? "cancelled"
      : primaryError instanceof Error
        ? "code" in primaryError
          ? String(primaryError.code)
          : primaryError.message
        : "provider_failed";
    const latestRun = await store.getRun(initial.id);
    const stopRequested =
      request.signal.aborted || latestRun?.status === "stopping";
    const hasRetainedTerminal = Boolean(latestRun?.terminalBinding);
    const latestOutputBytes = Number(
      latestRun?.outputCursor ?? persistedOutputBytes,
    );
    const fallbackRemainingMs = remainingMs - (Date.now() - executionStarted);
    const fallbackRemainingBytes = maxOutputBytes - latestOutputBytes;
    const captured = params.getCapturedOutput();

    const fallbackCandidate =
      !reattached && !alreadyFellBack
        ? params.resolveFallbackAdapter(initial.snapshot)
        : null;
    const decision = fallbackCandidate
      ? shouldTriggerScheduledFallback({
          errorCode: primaryCode,
          errorMessage:
            primaryError instanceof Error ? primaryError.message : undefined,
          outputTail: captured.tail,
          signalAborted: stopRequested,
          hasRetainedTerminal,
          alreadyFellBack,
          remainingWallTimeMs: fallbackRemainingMs,
          remainingOutputBytes: fallbackRemainingBytes,
        })
      : { trigger: false, reason: "" };

    if (!fallbackCandidate || !decision.trigger) {
      throw primaryError;
    }

    return await runActivatedFallback({
      initial,
      previous,
      cwd,
      request,
      target: fallbackCandidate.target,
      fallbackAdapter: fallbackCandidate.adapter,
      primaryCode,
      triggerReason: decision.reason,
      captured,
      latestOutputBytes,
      persistedOutputBytes,
      resuming,
      fallbackRemainingMs,
      maxOutputBytes,
      ownerId,
      store,
      onFallbackActivated: params.onFallbackActivated,
    });
  }
}

async function runActivatedFallback(params: {
  initial: ScheduledRun;
  previous: ScheduledRun | null;
  cwd: string;
  request: ScheduledProviderRequest;
  target: ResolvedScheduledFallbackTarget;
  fallbackAdapter: ScheduledProviderAdapter;
  primaryCode: string;
  triggerReason: string;
  captured: { tail: string; emittedBytes: number; sawThread: boolean };
  latestOutputBytes: number;
  persistedOutputBytes: number;
  resuming: boolean;
  fallbackRemainingMs: number;
  maxOutputBytes: number;
  ownerId: string;
  store: ScheduledTaskStore;
  onFallbackActivated: (fb: ScheduledFallbackExecution) => void;
}): Promise<FallbackExecutionOutcome> {
  const {
    initial,
    previous,
    cwd,
    request,
    target,
    fallbackAdapter,
    primaryCode,
    triggerReason,
    captured,
    latestOutputBytes,
    persistedOutputBytes,
    resuming,
    fallbackRemainingMs,
    maxOutputBytes,
    ownerId,
    store,
  } = params;
  const fallbackExecution: ScheduledFallbackExecution = {
    fromProvider: initial.snapshot.provider,
    ...(initial.snapshot.model ? { fromModel: initial.snapshot.model } : {}),
    toProvider: target.provider,
    ...(target.model ? { toModel: target.model } : {}),
    ...(target.effort ? { toEffort: target.effort } : {}),
    triggerCode: primaryCode,
    triggerReason,
    switchedAt: new Date().toISOString(),
  };
  params.onFallbackActivated(fallbackExecution);

  logger.warn("scheduled-tasks.execution.fallback", {
    component: "scheduled-tasks",
    runId: initial.id,
    taskId: initial.taskId,
    fromProvider: fallbackExecution.fromProvider,
    fromModel: fallbackExecution.fromModel ?? null,
    toProvider: fallbackExecution.toProvider,
    toModel: fallbackExecution.toModel ?? null,
    triggerCode: primaryCode,
    triggerReason,
  });

  const fromLabel = `${fallbackExecution.fromProvider}${fallbackExecution.fromModel ? ` (${fallbackExecution.fromModel})` : ""}`;
  const toLabel = `${fallbackExecution.toProvider}${fallbackExecution.toModel ? ` (${fallbackExecution.toModel})` : ""}`;
  await store.appendOutput(
    initial.id,
    `\n[Runweave Fallback] 主模型 ${fromLabel} 遇到故障（${primaryCode}: ${triggerReason}），已自动切换至备选模型 ${toLabel} 继续执行。\n`,
    maxOutputBytes,
  );
  const afterBannerBytes = Number(
    (await store.getRun(initial.id))?.outputCursor ?? latestOutputBytes,
  );
  const hadPriorProgress =
    captured.sawThread ||
    captured.emittedBytes > 0 ||
    latestOutputBytes > persistedOutputBytes ||
    resuming;
  const priorContinuationContext = [
    initial.summary?.trim() ? `前序阻塞摘要：\n${initial.summary.trim()}` : "",
    initial.continuation?.recovery?.evidence?.trim()
      ? `前序阻塞证据：\n${initial.continuation.recovery.evidence.trim()}`
      : "",
    initial.continuation?.recovery?.nextStep?.trim()
      ? `前序待确认事项：\n${initial.continuation.recovery.nextStep.trim()}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  const fallbackPrompt = buildScheduledFallbackPrompt({
    basePrompt: initial.continuationInput
      ? `${previousBlockerPrompt(initial, previous)}${priorContinuationContext ? `\n\n${priorContinuationContext}` : ""}\n\n用户补充回复：\n${initial.continuationInput}`
      : previousBlockerPrompt(initial, previous),
    fromProvider: initial.snapshot.provider,
    fromModel: initial.snapshot.model,
    toProvider: target.provider,
    toModel: target.model,
    triggerCode: primaryCode,
    triggerReason,
    priorOutputTail: captured.tail,
    hadPriorProgress,
    cwd,
  });
  const fallbackRequest: ScheduledProviderRequest = {
    ...request,
    prompt: fallbackPrompt,
    verificationPrompt:
      request.verificationPrompt ??
      (initial.continuationInput
        ? `${initial.snapshot.prompt}\n\n${initial.continuationInput}`
        : initial.snapshot.prompt),
    resumeThreadId: undefined,
    model: target.model,
    effort: target.effort,
    maxWallTimeMs: Math.max(1, fallbackRemainingMs),
    maxOutputBytes: Math.max(1, maxOutputBytes - afterBannerBytes),
    initialOutputBytes: afterBannerBytes,
    initialOutputText: undefined,
    onOutput: (text) => store.appendOutput(initial.id, text, maxOutputBytes),
    onThread: async (threadId) => {
      await store.setRunThread(initial.id, ownerId, threadId, {
        provider: target.provider,
        replace: true,
      });
    },
  };
  const result = await fallbackAdapter.run(fallbackRequest);
  return {
    result,
    switchedViaFallback: true,
    finalProviderId: target.provider,
    fallbackExecution,
  };
}

export function mergeFallbackArtifacts(
  switchedViaFallback: boolean,
  fallbackExecution: ScheduledFallbackExecution | null | undefined,
  artifacts: ScheduledProviderResult["artifacts"],
): ScheduledRun["artifacts"] {
  const fallbackArtifact =
    switchedViaFallback && fallbackExecution
      ? [
          {
            label: "跨模型自动回退",
            kind: "text" as const,
            text: `${fallbackExecution.fromProvider}${fallbackExecution.fromModel ? ` (${fallbackExecution.fromModel})` : ""} → ${fallbackExecution.toProvider}${fallbackExecution.toModel ? ` (${fallbackExecution.toModel})` : ""} [${fallbackExecution.triggerCode}: ${fallbackExecution.triggerReason}]`,
          },
        ]
      : [];
  return [...fallbackArtifact, ...(artifacts ?? [])];
}

export function providerErrorMessage(code: string): string {
  switch (code) {
    case "provider_timeout":
      return "The scheduled run exceeded its time limit";
    case "provider_output_limit_exceeded":
      return "The scheduled run exceeded its output limit";
    case "context_unavailable":
      return "The scheduled project directory is unavailable";
    case "provider_unavailable":
      return "The requested provider is unavailable";
    case "provider_thread_mismatch":
      return "恢复的对话身份不匹配，已停止自动继续。";
    case "provider_thread_missing":
      return "The provider did not return a persistent thread identity";
    case "provider_completion_missing":
      return "The provider exited without a confirmed completion event";
    case "provider_terminal_taken_over":
      return "用户已接管执行终端，已停止自动管理并保留终端。";
    case "provider_terminal_changed":
      return "执行终端或对话已变化，无法确认本次任务结果。";
    case "provider_history_unavailable":
      return "无法读取执行终端的原生对话记录，未确认任务成功。";
    case "provider_result_invalid":
      return "Agent 未返回有效的任务结果，无法确认成功。请查看输出或打开对话。";
    case "provider_output_persist_failed":
      return "运行输出或对话身份保存失败，已停止执行，请检查存储状态。";
    case "provider_stdin_failed":
      return "无法向 Agent 发送任务，请检查 CLI 启动输出。";
    case "provider_exit_nonzero":
      return "Agent 异常退出，请展开输出检查认证、配置或 CLI 错误。";
    case "interrupted":
      return "Backend stopped before execution completion could be confirmed; the prompt was not replayed";
    case "cancelled":
    case "provider_cancelled":
      return "The scheduled run was cancelled";
    default:
      if (code.includes("Timed out waiting for the terminal zsh prompt")) {
        return "等待终端 Shell 初始化超时，可能被交互式启动提示阻塞（如 Oh My Zsh 更新确认）；请查看保留终端或检查 Shell 启动配置。";
      }
      return "The scheduled provider failed";
  }
}
