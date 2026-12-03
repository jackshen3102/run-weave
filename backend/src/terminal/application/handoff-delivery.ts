import { randomUUID } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CreateTerminalContextHandoffRequest,
  HandoffPostReviewOptions,
} from "@runweave/shared/terminal/context-handoff";
import type {
  TerminalSessionManager,
  TerminalSessionRecord,
} from "../manager/manager";
import type { TerminalTextAttachmentDelivery } from "../attachments/text-attachment-delivery";
import { readCodexContext } from "../runtime/codex-context";
import { getAgentForCommand } from "../state/terminal-state-service";
import { isInteractiveShellName } from "../tmux/internals";
import type { TmuxPaneInfo } from "../tmux/service";
import type { TerminalSessionCreationOptions } from "./create-session";
import { sendInputToSession } from "./input-dispatcher";
import { buildPaneTarget } from "./panel-common";
import { resolveEffectivePanelActiveCommand } from "./panel-metadata";

function isShellForeground(paneCommand: string | null): boolean {
  const normalized = paneCommand?.trim();
  if (!normalized) return true;
  return isInteractiveShellName(path.basename(normalized));
}

function resolveLiveHandoffAgent(
  livePane: TmuxPaneInfo,
  panelActiveCommand: string | null | undefined,
  generation?: string,
) {
  // Wait until the foreground process has actually left the interactive shell,
  // so shell prompts (e.g. zsh `❯`) cannot satisfy a CLI screen readiness probe.
  if (isShellForeground(livePane.paneCommand)) {
    return null;
  }
  const direct =
    getAgentForCommand(livePane.paneCommand) ??
    getAgentForCommand(livePane.activeCommand);
  if (direct) {
    return direct;
  }
  if (generation && livePane.agentPrepareExit === `pending:${generation}`) {
    const prepared = getAgentForCommand(livePane.agentPrepareCommand);
    if (prepared) {
      return prepared;
    }
  }
  return getAgentForCommand(
    resolveEffectivePanelActiveCommand(livePane, panelActiveCommand),
  );
}

function isScreenReadyForHandoff(
  agent: CreateTerminalContextHandoffRequest["targetAgent"],
  screen: string,
): boolean {
  if (agent === "claude") {
    const isTrustPrompt = /Yes, I trust this folder|Quick safety check:/u.test(
      screen,
    );
    return !isTrustPrompt && /^\s*❯/mu.test(screen);
  }
  if (agent === "codex") {
    return /^\s*›/mu.test(screen);
  }
  if (agent === "agy") {
    const parts = screen.split(/^─+[ \t]*$/m);
    const composer = parts.at(-2)?.trim();
    const footer = parts.at(-1)?.trim();
    return (
      parts.length >= 3 &&
      Boolean(composer?.startsWith(">")) &&
      Boolean(footer && /^\? for shortcuts(?:\s|$)/m.test(footer))
    );
  }
  if (agent === "traex") {
    const parts = screen.split(/^─+[ \t]*$/m);
    const composer = parts.at(-2)?.trim();
    const footer = parts.at(-1)?.trim();
    return (
      parts.length >= 3 &&
      Boolean(composer?.startsWith("❯")) &&
      Boolean(footer && /\? for shortcuts|← for agents/.test(footer))
    );
  }
  return false;
}

export function composeHandoffDeliveryMessage(options: {
  prompt: string;
  planRelativePaths: readonly string[];
  postReview?: HandoffPostReviewOptions;
  hasDocument: boolean;
}): string {
  const sections: string[] = [];
  if (options.planRelativePaths.length > 0) {
    const formattedPaths = options.planRelativePaths
      .map((relativePath) => `\`${relativePath}\``)
      .join("、");
    sections.push(`计划文件：${formattedPaths}`);
  }
  const trimmedPrompt = options.prompt.trim();
  if (trimmedPrompt) {
    sections.push(
      options.hasDocument ? `本次附加指令：\n${trimmedPrompt}` : trimmedPrompt,
    );
  } else if (options.hasDocument) {
    sections.push("请阅读交接上下文，等待下一步指令。");
  }
  if (options.postReview?.enabled) {
    const profileFlag = options.postReview.profileId
      ? ` --agent-profile ${options.postReview.profileId}`
      : "";
    sections.push(
      [
        "完成后置要求（独立代码 Review）：",
        `- 仅当本次计划已全部实施并完成必要验证、且工作区存在实际代码改动时，按 \`$toolkit:review-agent\` 执行 \`"\${RUNWEAVE_CLI_BIN:-rw}" terminal review start --request-id <新UUID>${profileFlag} --json\` 发起一次独立代码 Review（不要自行代替审查，不要改用通用子 Agent 绕过）。`,
        "- 如果中途需要用户确认、缺少关键信息、遇到阻塞，或计划尚未全部完成而暂停向用户汇报，不要发起 Review；等用户确认并彻底完成全部计划后再发起。",
        "- 发起后确认返回 `reviewId` 且 `resultDelivery` 为 `source_conversation`，立即向用户简要汇报完成情况与 `reviewId` 并结束当前轮；切勿调用 `rw terminal review wait`、切勿轮询 `show` 或等待 Reviewer 完成，让独立 Reviewer 异步完成并自动回传结果。",
        "- 同一审查事项的 CLI 自动复审最多 3 轮有效审查（总尝试兜底 5 次）；收到“已达自动 Review 上限”回传或 `review_round_limit_reached` 后立即停止自动复审并直接汇报用户。",
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}

export async function deliverHandoff(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  delivery: TerminalTextAttachmentDelivery,
  session: TerminalSessionRecord,
  panelId: string,
  request: CreateTerminalContextHandoffRequest,
  document: string | null,
  generation?: string,
  planRelativePaths: readonly string[] = [],
) {
  const panel = manager.getPanel(panelId);
  const pane =
    panel && options.tmuxService
      ? buildPaneTarget(session, options.tmuxService, panel)
      : undefined;
  const agent = request.targetAgent;
  const validate = () => {
    if (
      manager.getSession(session.id)?.status !== "running" ||
      session.projectId !== request.targetProjectId ||
      (panel &&
        (manager.getPanel(panelId)?.status !== "running" ||
          manager.getPanelWorkspace(session.id)?.activePanelId !== panelId ||
          (generation &&
            !manager.matchesPanelAgentOperationGeneration(
              session.id,
              panelId,
              generation,
              agent,
            ))))
    )
      throw new Error("目标终端或启动操作已变化");
  };
  const deadline = Date.now() + 45_000;
  while (true) {
    validate();
    const state = (panel ?? session).terminalState;
    const codex = panel && agent === "codex" ? readCodexContext(panel) : null;
    const livePane = pane
      ? (await options.tmuxService!.listPanes(pane)).find(
          (candidate) => candidate.paneId === pane.paneId,
        )
      : undefined;
    if (pane && !livePane) {
      throw new Error("目标终端面板已退出");
    }
    const cli = livePane
      ? resolveLiveHandoffAgent(livePane, panel?.activeCommand, generation)
      : null;
    const registered = agent === "pi" && !!panel?.pi;
    if (
      generation &&
      codex?.managed &&
      codex.context &&
      codex.context.operationId !== generation
    )
      throw new Error("目标 Codex 启动代次已变化");
    if (
      generation &&
      livePane?.agentPrepareExit?.startsWith(`exit:${generation}:`)
    ) {
      throw new Error("目标 CLI 启动后提前退出");
    }
    if (
      codex?.managed
        ? codex.context?.inputReady &&
          !codex.context.closed &&
          codex.context.primaryThreadId === codex.context.displayedThreadId
        : registered ||
          (state?.state === "agent_idle" &&
            state.agent === agent &&
            (!pane || cli === agent))
    )
      break;
    if (
      !codex?.managed &&
      pane &&
      cli === agent &&
      (agent === "claude" ||
        agent === "codex" ||
        agent === "agy" ||
        agent === "traex")
    ) {
      const screen = await options.tmuxService!.capturePaneSnapshot(pane);
      if (isScreenReadyForHandoff(agent, screen)) break;
    }
    if (Date.now() >= deadline) throw new Error("等待目标 CLI 输入就绪超时");
    await delay(250);
  }
  validate();
  const threadId = panel
    ? (readCodexContext(panel).context?.displayedThreadId ??
        panel.threadId ??
        panel.lastThreadId)
    : (session.threadId ?? session.lastThreadId);
  const deliveryMessage = composeHandoffDeliveryMessage({
    prompt: request.prompt,
    planRelativePaths,
    postReview: request.postReview,
    hasDocument: document !== null,
  });
  if (document === null) {
    await sendInputToSession(
      manager,
      { ...options, supervisorInput: true, handoffAgent: agent, validateSupervisorTarget: validate },
      session,
      deliveryMessage,
      "prompt_replace",
      request.operationId,
      pane,
      request.submitPrompt,
    );
    return null;
  }
  const preparation = delivery.prepare(session.id, panelId);
  const file = await delivery.create(session.id, {
    operationId: randomUUID(),
    preparationId: preparation.preparationId,
    purpose: "composer",
    panelId,
    expectedThreadId: threadId,
    text: document,
  });
  validate();
  await delivery.composer(
    session.id,
    {
      operationId: request.operationId,
      panelId,
      textAttachmentIds: [file.id],
      data: deliveryMessage,
      mode: "prompt_replace",
      submit: request.submitPrompt,
    },
    undefined,
    { validateTarget: validate, agent },
  );
  return file.filePath;
}
