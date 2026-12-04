import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  HANDOFF_ATTACHMENT_SAFE_BYTES,
  type CreateTerminalContextHandoffRequest,
  type HandoffPostReviewOptions,
} from "@runweave/shared/terminal/context-handoff";
import { attachFullHistoryArchiveToHandoff } from "@runweave/shared/terminal/handoff-budgeter";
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

export async function writeManagedHandoffArchive(
  attachmentsRoot: string,
  operationId: string,
  verbatimDocument: string,
): Promise<string> {
  const archiveDir = path.join(attachmentsRoot, "handoff-archives");
  await mkdir(archiveDir, { recursive: true, mode: 0o700 });
  const safeOp = operationId.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80) || randomUUID();
  const targetPath = path.join(archiveDir, `${safeOp}-full.md`);
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  const handle = await open(tmpPath, "wx", 0o600);
  try {
    await handle.writeFile(verbatimDocument, "utf8");
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    await rename(tmpPath, targetPath);
    await chmod(targetPath, 0o600);
    return targetPath;
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(tmpPath).catch(() => undefined);
  }
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

export function fitDocumentToAttachmentEnvelope(
  document: string,
  archivePath: string,
  maxBytes = HANDOFF_ATTACHMENT_SAFE_BYTES,
): string {
  const totalBytes = Buffer.byteLength(document, "utf8");
  if (totalBytes <= maxBytes) return document;
  const notice = `\n\n> [Zero-Loss Archive] 完整无截断交接原文（${totalBytes.toLocaleString()} bytes）已归档至：\`${archivePath}\`，如需查看中段完整细节请直接读取该文件。\n\n`;
  const noticeBytes = Buffer.byteLength(notice, "utf8");
  const room = Math.max(1024, maxBytes - noticeBytes);
  const headBytes = Math.floor(room * 0.6);
  const tailBytes = room - headBytes;
  const head = sliceUtf8Head(document, headBytes);
  const tail = sliceUtf8Tail(document, tailBytes);
  return `${head}${notice}${tail}`;
}

export interface DeliverHandoffArchiveOptions {
  /** Pre-materialized verbatim archive path on disk (must not be overwritten by compacted text). */
  fullHistoryPath?: string | null;
  /** Complete verbatim transcript to archive if not yet written to disk. */
  verbatimDocument?: string | null;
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
  archiveOptions?: DeliverHandoffArchiveOptions,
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
  let attachmentText = document;
  let archivePath = archiveOptions?.fullHistoryPath ?? null;
  if (!archivePath && archiveOptions?.verbatimDocument) {
    archivePath = await writeManagedHandoffArchive(
      delivery.files.root,
      request.operationId,
      archiveOptions.verbatimDocument,
    );
    const patched = attachFullHistoryArchiveToHandoff(
      {
        document: attachmentText,
        coverage: {
          totalMessages: 0,
          includedMessages: 0,
          omittedMessages: 0,
          includedTurns: 0,
          omittedTurns: 0,
          partialTurns: 0,
          handoffBytes: Buffer.byteLength(attachmentText, "utf8"),
          budgetBytes: HANDOFF_ATTACHMENT_SAFE_BYTES,
        },
      },
      archivePath,
      Buffer.byteLength(archiveOptions.verbatimDocument, "utf8"),
    );
    attachmentText = patched.document;
  }
  if (Buffer.byteLength(attachmentText, "utf8") > HANDOFF_ATTACHMENT_SAFE_BYTES) {
    if (!archivePath) {
      const existingMatch = /^Full Verbatim Transcript Archive: (.+)$/m.exec(attachmentText);
      const candidate = existingMatch?.[1]?.trim();
      const archiveRoot = path.resolve(delivery.files.root, "handoff-archives") + path.sep;
      if (candidate && path.resolve(candidate).startsWith(archiveRoot)) {
        archivePath = candidate;
      }
    }
    if (!archivePath) {
      archivePath = await writeManagedHandoffArchive(
        delivery.files.root,
        request.operationId,
        attachmentText,
      );
    }
    attachmentText = fitDocumentToAttachmentEnvelope(attachmentText, archivePath);
  }
  const preparation = delivery.prepare(session.id, panelId);
  const file = await delivery.create(session.id, {
    operationId: randomUUID(),
    preparationId: preparation.preparationId,
    purpose: "composer",
    panelId,
    expectedThreadId: threadId,
    text: attachmentText,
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
