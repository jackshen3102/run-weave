import { realpathSync } from "node:fs";
import type {
  SideChatExecutorMode,
  SideChatExecutorOption,
  SideChatExecutorProvider,
  SideChatSourceRef,
  SideChatSourceSnapshot,
} from "@runweave/shared/side-chat";
import type { ConversationTurn } from "@runweave/shared/terminal/conversation";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import { readTerminalConversation } from "../terminal/application/conversation";
import type { TmuxService } from "../terminal/tmux/service";
import {
  buildSideChatContextDelta,
  buildSideChatContextPackage,
  type SideChatContextDelta,
} from "./context-builder";
import { SideChatError } from "./error";
import {
  listSideChatExecutors,
  resolveSideChatExecutionPlan,
} from "./executor";
import {
  assertLocalSideChatEnvironment,
  SideChatProvider,
  type ProviderThread,
} from "./provider";
import {
  assertSideChatSourceIdentity,
  resolveSourceIdentity,
  type ResolvedSourceIdentity,
} from "./source-identity";

export {
  assertSideChatSourceIdentity,
  resolveSourceIdentity,
  sideChatSourceStatus,
  sourceKey,
  sourceOwner,
  type ResolvedSourceIdentity,
} from "./source-identity";

const PERMISSIONS_SUMMARY =
  "来源项目只读；系统运行所需读取；临时目录禁用；无网络、MCP、Apps、Hooks、子 Agent、自动目标续接或提权";

export interface ResolvedSideChatSource {
  source: SideChatSourceSnapshot;
  initialContextDocument: string | null;
  executors: SideChatExecutorOption[];
  recommendedExecutor: {
    provider: SideChatExecutorProvider;
    model: string | null;
    mode: SideChatExecutorMode;
  };
}

function previewFromTurns(
  turns: readonly ConversationTurn[],
): Array<{ role: "user" | "assistant"; text: string }> {
  const last = turns.at(-1);
  if (!last) return [];
  const items: Array<{ role: "user" | "assistant"; text: string }> = [];
  for (const msg of last.messages) {
    if (msg.text.trim()) {
      items.push({ role: msg.role, text: msg.text.slice(0, 4000) });
    }
  }
  if (!items.some((item) => item.role === "assistant") && last.actions) {
    const summaryParts: string[] = [];
    if (last.actions.editedFiles.length) {
      summaryParts.push(`已编辑：${last.actions.editedFiles.slice(0, 6).join(", ")}`);
    }
    if (last.actions.commands.length) {
      summaryParts.push(
        `命令：${last.actions.commands.slice(-2).map((c) => c.command).join(" ; ")}`,
      );
    }
    if (summaryParts.length) {
      items.push({
        role: "assistant",
        text: `[进行中动作摘要] ${summaryParts.join(" · ")}`,
      });
    }
  }
  return items;
}

function codexNativeSnapshot(
  thread: ProviderThread,
  identity: ResolvedSourceIdentity,
): SideChatSourceSnapshot | null {
  if (thread.environments != null) {
    assertLocalSideChatEnvironment(thread, identity.cwd);
  }
  const completedTurns = thread.turns.filter(
    (turn) => turn.status === "completed",
  );
  const last = completedTurns.at(-1);
  if (
    !last ||
    thread.id !== identity.expectedPrimaryThreadId ||
    thread.ephemeral ||
    realpathSync(thread.cwd) !== identity.cwd ||
    !thread.model
  ) {
    return null;
  }
  const preview = (last.items ?? []).flatMap<{
    role: "user" | "assistant";
    text: string;
  }>((item) => {
    if (
      item.type === "agentMessage" &&
      item.text &&
      item.phase !== "commentary"
    ) {
      return [{ role: "assistant" as const, text: item.text.slice(0, 4000) }];
    }
    const user = item as typeof item & {
      content?: Array<{ type: string; text?: string }>;
    };
    if (item.type === "userMessage") {
      return [
        {
          role: "user" as const,
          text: (user.content ?? [])
            .filter((part) => part.type === "text")
            .map((part) => part.text ?? "")
            .join("\n")
            .slice(0, 4000),
        },
      ];
    }
    return [];
  });
  if (
    !preview.some((item) => item.role === "user") ||
    !preview.some((item) => item.role === "assistant")
  ) {
    return null;
  }
  return {
    terminalSessionId: identity.terminalSessionId,
    panelId: identity.panelId,
    expectedPrimaryThreadId: identity.expectedPrimaryThreadId,
    lastCompletedTurnId: last.id,
    sourceProvider: "codex",
    executorMode: "native_fork",
    executorProvider: "codex",
    turnNumber: thread.turns.findIndex((turn) => turn.id === last.id) + 1,
    syncedCompletedTurnCount: completedTurns.length,
    model: thread.model,
    cwd: identity.cwd,
    preview,
    permissions: PERMISSIONS_SUMMARY,
  };
}

async function tryResolveCodexNativeSource(
  manager: TerminalSessionManager,
  before: ResolvedSourceIdentity,
  executors: SideChatExecutorOption[],
  options?: {
    expected?: SideChatSourceRef;
    executorProvider?: SideChatExecutorProvider;
    model?: string;
    tmux?: TmuxService;
  },
): Promise<ResolvedSideChatSource | null> {
  const provider = new SideChatProvider(before.cwd);
  try {
    await provider.initialize();
    const { thread } = await provider
      .read(before.expectedPrimaryThreadId)
      .catch(() => ({ thread: null as ProviderThread | null }));
    if (!thread) return null;
    const nativeSnap = codexNativeSnapshot(thread, before);
    if (!nativeSnap) return null;
    const plan = resolveSideChatExecutionPlan({
      sourceProvider: "codex",
      hasCompletedTurn: true,
      sourceModel: nativeSnap.model,
      requestedExecutor: options?.executorProvider,
      requestedModel: options?.model,
      executors,
    });
    if (plan.executorMode !== "native_fork") return null;
    const after = await resolveSourceIdentity(
      manager,
      before.terminalSessionId,
      before.panelId,
      options?.tmux,
    );
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      throw new SideChatError(409, "SOURCE_CHANGED", "来源已变化，请重新打开旁聊");
    }
    if (
      options?.expected &&
      (nativeSnap.expectedPrimaryThreadId !==
        options.expected.expectedPrimaryThreadId ||
        nativeSnap.lastCompletedTurnId !== options.expected.lastCompletedTurnId)
    ) {
      throw new SideChatError(
        409,
        "SOURCE_CHANGED",
        "来源完成轮次已更新，请重新打开旁聊",
      );
    }
    return {
      source: nativeSnap,
      initialContextDocument: null,
      executors,
      recommendedExecutor: {
        provider: plan.executorProvider,
        model: plan.model,
        mode: plan.executorMode,
      },
    };
  } finally {
    await provider.close();
  }
}

export async function resolveSideChatSource(
  manager: TerminalSessionManager,
  terminalId: string,
  panelId?: string,
  options?: {
    expected?: SideChatSourceRef;
    executorProvider?: SideChatExecutorProvider;
    model?: string;
    tmux?: TmuxService;
  },
): Promise<ResolvedSideChatSource> {
  const before = await resolveSourceIdentity(
    manager,
    terminalId,
    panelId,
    options?.tmux,
  );
  const executors = await listSideChatExecutors();

  if (
    before.sourceProvider === "codex" &&
    (!options?.executorProvider || options.executorProvider === "codex")
  ) {
    const nativeResolved = await tryResolveCodexNativeSource(
      manager,
      before,
      executors,
      options,
    );
    if (nativeResolved) return nativeResolved;
  }

  const conversation = await readTerminalConversation(
    manager,
    terminalId,
    {
      panelId: before.panelId,
      expectedThreadId: before.expectedPrimaryThreadId,
      includeActions: true,
    },
    AbortSignal.timeout(20_000),
    options?.tmux,
  ).catch((error: unknown) => {
    throw new SideChatError(
      422,
      "SOURCE_HISTORY_UNAVAILABLE",
      error instanceof Error && error.message
        ? error.message
        : "来源会话历史暂不可读，无法建立旁聊",
    );
  });

  if (conversation.availability !== "available") {
    throw new SideChatError(
      422,
      "SOURCE_HISTORY_UNAVAILABLE",
      "来源会话记录尚未落盘或暂不可读，请稍后重试",
    );
  }
  const visibleTurns = conversation.turns.filter(
    (turn) => turn.messages.length > 0 || Boolean(turn.actions),
  );
  if (!visibleTurns.length) {
    throw new SideChatError(
      422,
      "SOURCE_HISTORY_INCOMPLETE",
      "来源会话暂无可投影的对话内容，请先发送一条指令后再试",
    );
  }

  const after = await resolveSourceIdentity(
    manager,
    terminalId,
    panelId,
    options?.tmux,
  );
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    throw new SideChatError(409, "SOURCE_CHANGED", "来源已变化，请重新打开旁聊");
  }

  const pkg = buildSideChatContextPackage({
    provider: before.sourceProvider,
    threadId: before.expectedPrimaryThreadId,
    cwd: before.cwd,
    turns: visibleTurns,
  });

  const completedTurns = pkg.hasInProgress
    ? visibleTurns.slice(0, -1)
    : visibleTurns;
  const lastCompleted = completedTurns.at(-1);
  const lastCompletedTurnId = lastCompleted?.id ?? "in_progress";

  if (
    options?.expected &&
    (before.expectedPrimaryThreadId !==
      options.expected.expectedPrimaryThreadId ||
      (options.expected.lastCompletedTurnId !== "in_progress" &&
        lastCompletedTurnId !== options.expected.lastCompletedTurnId))
  ) {
    throw new SideChatError(
      409,
      "SOURCE_CHANGED",
      "来源完成轮次已更新，请重新打开旁聊",
    );
  }

  const plan = resolveSideChatExecutionPlan({
    sourceProvider: before.sourceProvider,
    hasCompletedTurn: completedTurns.length > 0,
    sourceModel: null,
    requestedExecutor: options?.executorProvider,
    requestedModel: options?.model,
    executors,
  });

  const preview = previewFromTurns(visibleTurns);
  const source: SideChatSourceSnapshot = {
    terminalSessionId: before.terminalSessionId,
    panelId: before.panelId,
    expectedPrimaryThreadId: before.expectedPrimaryThreadId,
    lastCompletedTurnId,
    sourceProvider: before.sourceProvider,
    executorMode: "portable_snapshot",
    executorProvider: plan.executorProvider,
    turnNumber: visibleTurns.length,
    syncedCompletedTurnCount: pkg.completedTurnCount,
    syncedRevision: pkg.revision,
    model: plan.model ?? "default",
    cwd: before.cwd,
    preview:
      preview.length > 0
        ? preview
        : [{ role: "user", text: "（当前会话已投影动作骨架）" }],
    permissions: PERMISSIONS_SUMMARY,
  };

  return {
    source,
    initialContextDocument: pkg.document,
    executors,
    recommendedExecutor: {
      provider: plan.executorProvider,
      model: plan.model,
      mode: "portable_snapshot",
    },
  };
}

export async function readSideChatSourceDelta(
  manager: TerminalSessionManager,
  source: SideChatSourceSnapshot,
  tmux?: TmuxService,
): Promise<SideChatContextDelta> {
  await assertSideChatSourceIdentity(manager, source, tmux);
  const conversation = await readTerminalConversation(
    manager,
    source.terminalSessionId,
    {
      panelId: source.panelId,
      expectedThreadId: source.expectedPrimaryThreadId,
      includeActions: true,
    },
    AbortSignal.timeout(20_000),
    tmux,
  ).catch((error: unknown) => {
    throw new SideChatError(
      422,
      "SOURCE_HISTORY_UNAVAILABLE",
      error instanceof Error && error.message
        ? error.message
        : "无法读取主会话最新进展",
    );
  });
  if (conversation.availability !== "available") {
    throw new SideChatError(
      422,
      "SOURCE_HISTORY_UNAVAILABLE",
      "主会话记录当前不可读",
    );
  }
  return buildSideChatContextDelta({
    provider: source.sourceProvider ?? "codex",
    threadId: source.expectedPrimaryThreadId,
    turns: conversation.turns,
    fromCompletedTurnCount: source.syncedCompletedTurnCount ?? 0,
    fromRevision: source.syncedRevision,
  });
}
