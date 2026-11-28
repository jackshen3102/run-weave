import type {
  InjectSideChatToTerminalResponse,
  SideChatSourceSnapshot,
} from "@runweave/shared/side-chat";
import type { TerminalSessionCreationOptions } from "../terminal/application/create-session";
import { sendInputToSession } from "../terminal/application/input-dispatcher";
import { buildPaneTarget } from "../terminal/application/panel-common";
import type { TerminalSessionManager } from "../terminal/manager/manager";
import { readCodexContext } from "../terminal/runtime/codex-context";
import { hasPendingTerminalInput } from "../terminal/runtime/input-admission";
import { isTmuxBackedSession } from "../terminal/runtime/launcher";
import { SideChatError } from "./error";
import { assertSideChatSourceIdentity, sourceOwner } from "./source";

export async function injectSideChatMessageToTerminal(input: {
  manager: TerminalSessionManager;
  terminalOptions?: TerminalSessionCreationOptions;
  source: SideChatSourceSnapshot;
  operationId: string;
  messageText: string;
  prefixText?: string;
}): Promise<InjectSideChatToTerminalResponse> {
  const { manager, terminalOptions, source, operationId } = input;
  const { terminal, panel } = sourceOwner(
    manager,
    source.terminalSessionId,
    source.panelId,
  );
  if (terminal.status !== "running" || panel.status !== "running") {
    throw new SideChatError(
      409,
      "SOURCE_NOT_RUNNING",
      "主终端未运行，无法直发；请复制或填入草稿",
    );
  }
  await assertSideChatSourceIdentity(manager, source, terminalOptions?.tmuxService);

  const provider = source.sourceProvider ?? "codex";
  if (provider === "codex") {
    const observed = readCodexContext(panel);
    if (observed.managed) {
      if (
        !observed.context ||
        observed.context.closed ||
        observed.context.primaryThreadId !== source.expectedPrimaryThreadId
      ) {
        throw new SideChatError(409, "SOURCE_CHANGED", "来源主会话已变化");
      }
      if (
        observed.context.displayedThreadId !== source.expectedPrimaryThreadId ||
        observed.context.displayedRunning !== false
      ) {
        throw new SideChatError(
          409,
          "SOURCE_NOT_IDLE",
          "主终端正在执行或未处于等待输入状态，请改用「填入主终端草稿」",
        );
      }
    }
  }

  const state = panel.terminalState;
  if (state?.state !== "agent_idle") {
    throw new SideChatError(
      409,
      "SOURCE_NOT_IDLE",
      "主终端当前未处于空闲等待输入状态，请改用「填入主终端草稿」",
    );
  }

  const paneId = panel.tmuxPaneId ?? null;
  if (hasPendingTerminalInput(terminal, paneId)) {
    throw new SideChatError(
      409,
      "SOURCE_HAS_DRAFT",
      "主终端存在未发送草稿，为避免覆盖请改用「填入主终端草稿」",
    );
  }

  const prefix = input.prefixText?.trim()
    ? `${input.prefixText.trim()}\n\n`
    : "[来自旁聊的结论参考]\n";
  const payload = `${prefix}${input.messageText.trim()}`;

  const paneTarget =
    isTmuxBackedSession(terminal) && terminalOptions?.tmuxService
      ? buildPaneTarget(terminal, terminalOptions.tmuxService, panel)
      : undefined;

  await sendInputToSession(
    manager,
    terminalOptions ?? {},
    terminal,
    payload,
    "prompt_paste",
    operationId,
    paneTarget,
    true,
    "Enter",
  );

  return {
    operationId,
    delivered: true,
    terminalSessionId: source.terminalSessionId,
    panelId: panel.id,
  };
}
