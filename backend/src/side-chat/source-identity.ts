import { realpathSync } from "node:fs";
import path from "node:path";
import type {
  SideChatSourceProvider,
  SideChatSourceRef,
  SideChatSourceSnapshot,
} from "@runweave/shared/side-chat";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import type { TerminalPanelRecord } from "../terminal/manager/records";
import { readClaudeConversationIdentity } from "../terminal/runtime/claude-conversation-identity";
import { readCodexContext } from "../terminal/runtime/codex-context";
import { getTerminalSessionAgent } from "../terminal/state/terminal-state-service";
import type { TmuxService } from "../terminal/tmux/service";
import { SideChatError } from "./error";

export interface ResolvedSourceIdentity {
  terminalSessionId: string;
  panelId: string;
  expectedPrimaryThreadId: string;
  sourceProvider: SideChatSourceProvider;
  cwd: string;
}

export function sourceOwner(
  manager: TerminalSessionManager,
  terminalSessionId: string,
  panelId?: string,
) {
  const terminal = manager.getSession(terminalSessionId);
  if (!terminal) {
    throw new SideChatError(404, "TERMINAL_NOT_FOUND", "来源终端不存在");
  }
  const id = panelId ?? manager.getPanelWorkspace(terminalSessionId)?.activePanelId;
  const panel = id ? manager.getPanel(id) : undefined;
  if (!panel || panel.terminalSessionId !== terminalSessionId) {
    throw new SideChatError(
      422,
      "SOURCE_IDENTITY_UNAVAILABLE",
      "尚未确认来源终端面板",
    );
  }
  return { terminal, panel };
}

export function normalizeSourceProvider(
  agent: string | null | undefined,
): SideChatSourceProvider | null {
  if (!agent) return null;
  if (agent === "codex" || agent === "agy" || agent === "claude" || agent === "pi") {
    return agent;
  }
  if (agent === "trae" || agent === "traecli" || agent === "traex") {
    return "traex";
  }
  return null;
}

function codexPrimaryThread(
  panel: TerminalPanelRecord,
  observed: ReturnType<typeof readCodexContext>,
): string | null {
  if (observed.managed) return observed.context?.primaryThreadId ?? null;
  if (panel.threadProvider === "codex" && panel.threadId) return panel.threadId;
  if (
    panel.lastThreadProvider === "codex" &&
    panel.lastThreadStatus === "idle" &&
    panel.terminalState?.agent === "codex" &&
    panel.terminalState.state === "agent_idle"
  ) {
    return panel.lastThreadId ?? null;
  }
  return null;
}

function genericPrimaryThread(
  panel: TerminalPanelRecord,
  provider: SideChatSourceProvider,
): string | null {
  const matches = (raw: string | null | undefined): boolean =>
    normalizeSourceProvider(raw) === provider;
  if (panel.threadId && matches(panel.threadProvider)) return panel.threadId;
  if (panel.lastThreadId && matches(panel.lastThreadProvider)) {
    return panel.lastThreadId;
  }
  return null;
}

export async function resolveSourceIdentity(
  manager: TerminalSessionManager,
  terminalId: string,
  panelId?: string,
  tmux?: TmuxService,
): Promise<ResolvedSourceIdentity> {
  const { terminal, panel } = sourceOwner(manager, terminalId, panelId);
  if (terminal.status !== "running" || panel.status !== "running") {
    throw new SideChatError(
      422,
      "SOURCE_NOT_RUNNING",
      "来源终端已退出，无法建立新的旁聊",
    );
  }
  if (/^(ssh|mosh)(\s|$)/u.test(path.basename(panel.activeCommand ?? ""))) {
    throw new SideChatError(
      422,
      "SOURCE_REMOTE_SHELL",
      "请连接运行 Agent 的电脑后打开旁聊，不能从 SSH shell 推断远端会话",
    );
  }
  const sourceProvider = normalizeSourceProvider(getTerminalSessionAgent(panel));
  if (!sourceProvider) {
    throw new SideChatError(
      422,
      "SOURCE_AGENT_UNSUPPORTED",
      "当前终端面板未运行支持旁聊的 Agent（支持 AGY / Codex / Claude / Pi / Trae）",
    );
  }

  let primary: string | null = null;
  if (sourceProvider === "codex") {
    const observed = readCodexContext(panel);
    const generation = manager.getPanelAgentOperationGeneration(
      terminalId,
      panel.id,
    );
    if (
      observed.managed &&
      generation &&
      observed.context?.operationId !== generation.operationId
    ) {
      throw new SideChatError(
        422,
        "SOURCE_GENERATION_UNCONFIRMED",
        "来源 Codex 启动代次尚未确认",
      );
    }
    if (observed.managed && (!observed.context || observed.context.closed)) {
      throw new SideChatError(
        422,
        "SOURCE_IDENTITY_UNAVAILABLE",
        "主 Codex 身份尚未确认",
      );
    }
    primary = codexPrimaryThread(panel, observed);
  } else if (sourceProvider === "claude") {
    const claudeId = tmux
      ? await readClaudeConversationIdentity(terminal, panel, tmux).catch(
          () => null,
        )
      : null;
    primary = claudeId?.threadId ?? genericPrimaryThread(panel, "claude");
  } else {
    primary = genericPrimaryThread(panel, sourceProvider);
  }

  if (!primary) {
    throw new SideChatError(
      422,
      "SOURCE_IDENTITY_UNAVAILABLE",
      `尚未确认当前 ${sourceProvider.toUpperCase()} 主会话身份，请先发送一条指令后再试`,
    );
  }

  return {
    terminalSessionId: terminalId,
    panelId: panel.id,
    expectedPrimaryThreadId: primary,
    sourceProvider,
    cwd: realpathSync(panel.cwd),
  };
}

export function sourceKey(ref: SideChatSourceRef): string {
  return JSON.stringify([
    ref.terminalSessionId,
    ref.panelId,
    ref.expectedPrimaryThreadId,
  ]);
}

export async function assertSideChatSourceIdentity(
  manager: TerminalSessionManager,
  source: SideChatSourceSnapshot,
  tmux?: TmuxService,
): Promise<void> {
  const current = await resolveSourceIdentity(
    manager,
    source.terminalSessionId,
    source.panelId,
    tmux,
  );
  if (
    current.expectedPrimaryThreadId !== source.expectedPrimaryThreadId ||
    current.cwd !== source.cwd
  ) {
    throw new SideChatError(409, "SOURCE_CHANGED", "来源主会话已变化");
  }
}

export function sideChatSourceStatus(
  manager: TerminalSessionManager,
  source: SideChatSourceSnapshot,
): "running" | "idle" | "unavailable" | "unknown" {
  try {
    const { terminal, panel } = sourceOwner(
      manager,
      source.terminalSessionId,
      source.panelId,
    );
    if (terminal.status !== "running" || panel.status !== "running") {
      return "unavailable";
    }
    const provider = source.sourceProvider ?? "codex";
    if (provider === "codex") {
      const { managed, context } = readCodexContext(panel);
      if (managed) {
        if (
          !context ||
          context.closed ||
          context.primaryThreadId !== source.expectedPrimaryThreadId
        ) {
          return "unavailable";
        }
        if (context.displayedThreadId === context.primaryThreadId) {
          return context.displayedRunning ? "running" : "idle";
        }
        return "unknown";
      }
      if (
        codexPrimaryThread(panel, { managed, context }) !==
          source.expectedPrimaryThreadId ||
        getTerminalSessionAgent(panel) !== "codex"
      ) {
        return "unavailable";
      }
    } else {
      const currentProvider = normalizeSourceProvider(
        getTerminalSessionAgent(panel),
      );
      if (currentProvider !== provider) return "unavailable";
      const currentThread = genericPrimaryThread(panel, provider);
      if (
        currentThread &&
        currentThread !== source.expectedPrimaryThreadId
      ) {
        return "unavailable";
      }
    }
    const state = panel.terminalState?.state;
    if (state === "agent_running" || state === "agent_starting") return "running";
    if (state === "agent_idle") return "idle";
    return "unknown";
  } catch {
    return "unavailable";
  }
}
