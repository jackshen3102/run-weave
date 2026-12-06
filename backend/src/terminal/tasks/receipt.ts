import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ConversationTurnActions } from "@runweave/shared/terminal/conversation";
import {
  RUNWEAVE_TASK_RESULT_PREFIX,
  type TaskDispatchReceiptOutcome,
  type TaskDispatchReceiptSummary,
  type TerminalTask,
  type TerminalTaskDispatch,
} from "@runweave/shared/terminal/task";
import type { AppServerHistoryGateway } from "../../work-history/app-server-history-gateway";
import { formatTurnActionsDigest } from "../application/turn-actions-digest";

const execFileAsync = promisify(execFile);
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

export const MAX_TASK_RESULT_DELIVERY_BYTES = 24 * 1024;
const MAX_SUMMARY_FIELD_BYTES = 16 * 1024;
export const MAX_RECEIPT_ACTIONS_DIGEST_BYTES = 4 * 1024;
const NEEDS_DECISION_HEADING_RE = /^(?:#{1,6}\s+)?\[NEEDS_DECISION\][ \t]*$/m;

export const SHARED_WORKSPACE_GIT_COUNT_NOTE =
  "全工作区口径，含父终端及其他并行任务改动；本子任务本轮观测到的改动仅以 actions.editedFiles 为准";

function sha256Hex(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  const encoded = utf8Encoder.encode(value);
  if (encoded.length <= maxBytes) return value;
  if (maxBytes <= 0) return "";
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return utf8Decoder.decode(encoded.subarray(0, end));
}

export function safePathSegment(raw: string): string {
  if (
    raw.length > 0 &&
    raw.length <= 100 &&
    raw !== "." &&
    raw !== ".." &&
    /^[a-z0-9.-]+$/.test(raw)
  ) {
    return raw;
  }
  const sanitized =
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "item";
  return `${sanitized}_${sha256Hex(raw).slice(0, 16)}`;
}

async function ensureTaskArtifactDirectory(
  baseDirectory: string,
  taskId: string,
): Promise<string> {
  await mkdir(baseDirectory, { recursive: true, mode: 0o700 });
  const resolvedBase = await realpath(baseDirectory);
  const taskDir = path.join(resolvedBase, safePathSegment(taskId));
  await mkdir(taskDir, { recursive: true, mode: 0o700 });
  const stat = await lstat(taskDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Task artifact directory cannot be a symlink");
  }
  const resolvedTaskDir = await realpath(taskDir);
  if (
    resolvedTaskDir !== path.resolve(taskDir) ||
    path.relative(resolvedBase, resolvedTaskDir).startsWith("..")
  ) {
    throw new Error("Task artifact directory escaped base root");
  }
  return resolvedTaskDir;
}

async function writePrivateFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.chmod(0o600);
    await handle.sync();
    await handle.close();
    await rename(temporaryPath, filePath);
    await chmod(filePath, 0o600);
  } finally {
    await handle.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
  }
}

/**
 * Strip CommonMark fenced code blocks (``` and ~~~) before checking for
 * line-start [NEEDS_DECISION] markers so quoted examples never false-positive.
 */
export function stripFencedCodeBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const outside: string[] = [];
  let activeFence: { char: "`" | "~"; length: number } | null = null;
  for (const line of lines) {
    if (!activeFence) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const fence = openMatch[1]!;
        const info = openMatch[2] ?? "";
        const char = fence[0] as "`" | "~";
        if (char === "~" || !info.includes("`")) {
          activeFence = { char, length: fence.length };
          continue;
        }
      }
      outside.push(line);
    } else {
      const closePattern = new RegExp(
        `^[ ]{0,3}${activeFence.char}{${activeFence.length},}[ \\t]*$`,
      );
      if (closePattern.test(line)) {
        activeFence = null;
      }
    }
  }
  return outside.join("\n");
}

export function detectNeedsDecision(markdown: string): boolean {
  if (!markdown.trim()) return false;
  return NEEDS_DECISION_LINE_PATTERN_MATCH(stripFencedCodeBlocks(markdown));
}

function NEEDS_DECISION_LINE_PATTERN_MATCH(stripped: string): boolean {
  return NEEDS_DECISION_HEADING_RE.test(stripped);
}

export function buildTaskDispatchMarker(
  taskId: string,
  dispatchId: string,
): string {
  return `任务投递标识：rw:${sha256Hex([taskId, dispatchId]).slice(0, 24)}`;
}

export async function writeTaskDispatchBrief(input: {
  baseDirectory: string;
  task: Pick<TerminalTask, "taskId" | "cwd" | "goal">;
  dispatchId: string;
  text: string;
  verifyCommands?: string[];
}): Promise<{ briefPath: string; prompt: string; wireText: string }> {
  const taskDir = await ensureTaskArtifactDirectory(
    input.baseDirectory,
    input.task.taskId,
  );
  const briefPath = path.join(
    taskDir,
    `${safePathSegment(input.dispatchId)}-brief.md`,
  );
  const verifyCommands = (input.verifyCommands ?? [])
    .map((cmd) => cmd.trim())
    .filter((cmd) => cmd.length > 0);

  const verifySection =
    verifyCommands.length > 0
      ? [
          "",
          "## 验证命令（Verify Commands）",
          "",
          "在收尾前请按需运行以下验证命令并核对退出码与结果：",
          ...verifyCommands.map((cmd) => `- \`${cmd}\``),
        ].join("\n")
      : "";

  const briefContent = [
    "# Runweave 同工作区子任务说明单 (Subtask Brief)",
    "",
    `- **Task ID**: \`${input.task.taskId}\``,
    `- **Dispatch ID**: \`${input.dispatchId}\``,
    `- **工作目录 (CWD)**: \`${input.task.cwd}\``,
    `- **职责目标 (Goal)**: ${input.task.goal}`,
    "",
    "## 角色定位（Subtask Role）",
    "你是受主控 Agent 委派的同工作区受控子任务执行者，默认姿态为「严守边界、聚焦职责目标、非交互收口」。只负责完成下方目标与验证并交付简洁客观结论，不越界改动其他任务文件，遇到范围歧义或需拍板分歧通过行首 `## [NEEDS_DECISION]` 交回主控。",
    "",
    "## 同工作区协作与安全守则（强制遵守）",
    "",
    "1. **禁破坏性 Git 与提交操作**：严禁执行 `git reset`、`git checkout`、`git clean`、`git stash`、`git commit`、`git push`（以及 `git restore` 等任何会丢弃、回滚或提交工作区变更的命令）。",
    "2. **禁共享环境全局副作用**：当前子终端与父终端及其他并行子任务共享同一工作区（Worktree），严禁擅自执行 `pnpm install`（或修改 `pnpm-lock.yaml` / `package-lock.json` 等锁文件）、全仓代码格式化（如 `prettier --write .`）、清理共享构建目录（如 `rm -rf dist`），或启动/停止/抢占共享 Dev Session 端口。只修改本任务职责范围内的文件，完整保留工作区其他已有改动。",
    "3. **非交互执行与行首 `## [NEEDS_DECISION]` 约定**：执行期间禁止调用交互式提问弹窗或终端阻塞确认挂起等待输入。若遇到需求歧义、范围冲突或必须由主控 Agent / 用户拍板的分歧，请在最终回复末尾**独立行行首**（切勿包裹在代码块内）输出：",
    "   `## [NEEDS_DECISION]`",
    "   并在其后清晰列出待拍板问题与备选方案，随后直接结束本轮回复。",
    verifySection,
    "",
    "## 本轮任务正文（Task Instructions）",
    "",
    input.text,
    "",
  ]
    .filter((section, idx) => !(idx === 15 && section === ""))
    .join("\n");

  await writePrivateFileAtomic(briefPath, briefContent);

  const prompt = [
    `请读取本轮同工作区子任务说明单文件：${JSON.stringify(briefPath)}（职责目标：${input.task.goal}）。`,
    "请严格遵守该任务单中的破坏性 Git/提交禁令、共享工作区环境禁令（禁 pnpm install / 全仓格式化 / rm -rf dist / 启停共享 Dev Session）及行首 ## [NEEDS_DECISION] 非交互约定执行任务，完成后在最终回复中简明汇总修改内容与验证结果。",
  ].join("\n");

  const marker = buildTaskDispatchMarker(input.task.taskId, input.dispatchId);
  const wireText = `${marker}\n\n${prompt}`;
  return { briefPath, prompt, wireText };
}

async function runGitQuiet(cwd: string, args: string[]): Promise<string | null> {
  try {
    const result = await execFileAsync("git", args, {
      cwd,
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        LC_ALL: "C",
        GIT_LITERAL_PATHSPECS: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
    return result.stdout;
  } catch {
    return null;
  }
}

function countGitPorcelainPaths(porcelainZ: string): number {
  const dirtyPaths = new Set<string>();
  const records = porcelainZ.split("\0");
  for (let i = 0; i < records.length; i += 1) {
    const entry = records[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const filePath = entry.slice(3);
    if (filePath) {
      dirtyPaths.add(filePath);
    }
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      i += 1;
    }
  }
  return dirtyPaths.size;
}

export async function collectWorkspaceGitSnapshot(
  cwd: string,
): Promise<TaskDispatchReceiptSummary["git"]> {
  const symbolicBranch = (
    await runGitQuiet(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])
  )?.trim();
  let branch = symbolicBranch || null;
  if (!branch) {
    const revBranch = (
      await runGitQuiet(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])
    )?.trim();
    if (revBranch && revBranch !== "HEAD") {
      branch = revBranch;
    }
  }
  const headCommit =
    (await runGitQuiet(cwd, ["rev-parse", "--short=12", "--verify", "HEAD"]))?.trim() ||
    null;
  const statusZ = await runGitQuiet(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  const workspaceDirtyFilesCount =
    statusZ !== null ? countGitPorcelainPaths(statusZ) : 0;
  return {
    branch,
    headCommit,
    workspaceDirtyFilesCount,
  };
}

function emptyTurnActions(): ConversationTurnActions {
  return {
    editedFiles: [],
    readFiles: [],
    commands: [],
  };
}

async function collectTurnActionsAndFinalReply(input: {
  history: AppServerHistoryGateway;
  task: TerminalTask;
  dispatch: TerminalTaskDispatch;
  fallbackFinalText?: string | null;
}): Promise<{
  actions: ConversationTurnActions;
  actionsStatus: "available" | "actions_unavailable";
  finalReply: string | null;
}> {
  const { history, task, dispatch } = input;
  if (!task.threadId) {
    return {
      actions: emptyTurnActions(),
      actionsStatus: "actions_unavailable",
      finalReply: input.fallbackFinalText?.trim() || null,
    };
  }
  const marker = buildTaskDispatchMarker(task.taskId, dispatch.dispatchId);
  try {
    const conversation = await history.getConversation(task.threadId, {
      provider: task.provider === "agy" ? "agy" : "codex",
      includeActions: true,
    });
    if (conversation?.availability === "available") {
      const matchedTurn =
        (dispatch.turnId
          ? conversation.turns.find(
              (turn) =>
                turn.id === dispatch.turnId ||
                (turn.rawTurnId != null && turn.rawTurnId === dispatch.turnId),
            )
          : undefined) ??
        conversation.turns.find((turn) =>
          turn.messages.some(
            (msg) =>
              msg.role === "user" &&
              ((dispatch.wireText.trim() &&
                msg.text.trim() === dispatch.wireText.trim()) ||
                msg.text.includes(marker)),
          ),
        );
      if (matchedTurn) {
        const actions: ConversationTurnActions = matchedTurn.actions
          ? {
              editedFiles: [...matchedTurn.actions.editedFiles],
              readFiles: [...matchedTurn.actions.readFiles],
              commands: matchedTurn.actions.commands.map((cmd) => ({ ...cmd })),
              ...(matchedTurn.actions.errors?.length
                ? { errors: [...matchedTurn.actions.errors] }
                : {}),
              ...(matchedTurn.actions.omittedCount
                ? { omittedCount: matchedTurn.actions.omittedCount }
                : {}),
            }
          : emptyTurnActions();
        const assistantMessages = matchedTurn.messages.filter(
          (msg) => msg.role === "assistant" && msg.text.trim().length > 0,
        );
        const finalPhaseMessages = assistantMessages.filter(
          (msg) => msg.phase === "final",
        );
        const chosenMessages =
          finalPhaseMessages.length > 0
            ? finalPhaseMessages
            : assistantMessages.length > 0
              ? [assistantMessages[assistantMessages.length - 1]!]
              : [];
        const replyText =
          chosenMessages.map((msg) => msg.text.trim()).join("\n\n").trim() ||
          input.fallbackFinalText?.trim() ||
          null;
        return { actions, actionsStatus: "available", finalReply: replyText };
      }
    }
  } catch {
    // Fall back to observation final text and explicitly mark actions_unavailable when App Server is unreachable.
  }
  return {
    actions: emptyTurnActions(),
    actionsStatus: "actions_unavailable",
    finalReply: input.fallbackFinalText?.trim() || null,
  };
}

export function formatTaskResultDeliveryText(input: {
  task: Pick<TerminalTask, "taskId" | "provider" | "goal" | "terminalSessionId">;
  dispatchId: string;
  summary: TaskDispatchReceiptSummary;
  fullTurnActions: ConversationTurnActions;
  finalReply?: string | null;
}): string {
  const { task, dispatchId, summary, fullTurnActions } = input;
  const headerLines = [
    `${RUNWEAVE_TASK_RESULT_PREFIX}${task.taskId}:${dispatchId}]`,
    `子任务回执 · taskId=${task.taskId} · dispatchId=${dispatchId} · provider=${task.provider} · outcome=${summary.outcome} · needsDecision=${summary.needsDecision}`,
    `职责目标：${task.goal}`,
  ];
  if (summary.error) {
    headerLines.push(`异常详情：[${summary.error.code}] ${summary.error.message}`);
  }

  const gitSection = [
    "### 1. 工作区 Git 快照",
    `- 分支: ${summary.git.branch ?? "(detached/unknown)"} · HEAD: ${summary.git.headCommit ?? "(unborn/unknown)"}`,
    `- 当前共享工作区总未提交文件数: ${summary.git.workspaceDirtyFilesCount}（${SHARED_WORKSPACE_GIT_COUNT_NOTE}）`,
  ].join("\n");

  const digest = formatTurnActionsDigest(
    fullTurnActions,
    MAX_RECEIPT_ACTIONS_DIGEST_BYTES,
  );
  const commandExitSummary =
    summary.actions.commands.length > 0
      ? summary.actions.commands
          .slice(0, 8)
          .map((cmd) => {
            const exitLabel =
              cmd.exitCode === undefined || cmd.exitCode === null
                ? "unknown"
                : String(cmd.exitCode);
            const tailNote = cmd.outputExcerpt
              ? ` | tail: ${cmd.outputExcerpt.replace(/\s+/gu, " ").trim().slice(0, 140)}`
              : cmd.failedExcerpt
                ? ` | err: ${cmd.failedExcerpt.replace(/\s+/gu, " ").trim().slice(0, 140)}`
                : "";
            return `  - \`${cmd.command}\` -> exitCode=${exitLabel}${tailNote}`;
          })
          .join("\n")
      : summary.actionsStatus === "actions_unavailable"
        ? "  - （动作历史不可读，命令记录缺失）"
        : "  - （本轮无外部命令记录）";
  const actionsUnavailableNotice =
    summary.actionsStatus === "actions_unavailable"
      ? [
          "- **动作观测状态（actionsStatus）**: `actions_unavailable`（未能从 App Server 读取本轮动作记录；`editedFiles`/`commands` 为空不代表无文件修改或未执行命令，请核对工作区 `git status`/`git diff` 或子终端现场）",
        ]
      : [];
  const actionsSection = [
    "### 2. 本轮观测动作摘要",
    ...actionsUnavailableNotice,
    `- actions.editedFiles: ${JSON.stringify(summary.actions.editedFiles)}`,
    "- 验证与执行命令退出码:",
    commandExitSummary,
    ...(digest
      ? [digest]
      : summary.actionsStatus === "actions_unavailable"
        ? []
        : ["- （纯分析/无改动轮次，动作摘要为空）"]),
  ].join("\n");

  const decisionNotice = summary.needsDecision
    ? "注意：子任务标记了 [NEEDS_DECISION]，请根据下方问题通过 `rw terminal task send` 答复子任务或向用户确认。\n"
    : "";
  const conclusionHeader = `### 3. 子任务末轮净结论（needsDecision=${summary.needsDecision}）\n${decisionNotice}`;
  const footer = [
    "",
    `完整回执文件（receiptPath）：${JSON.stringify(summary.receiptPath)}`,
    `提示：如需继续追问该子任务请使用 \`rw terminal task send ${task.taskId} ...\`；若该子任务已完结且无需保留终端现场，可调用 \`rw terminal delete ${task.terminalSessionId ?? "<terminalSessionId>"}\` 释放并发名额。`,
  ].join("\n");

  const rawBody =
    input.finalReply?.trim() ||
    summary.finalSummary?.trim() ||
    (summary.error
      ? `子任务未正常完成（${summary.outcome}）：${summary.error.message}`
      : "（子任务未输出文本结论）");

  const prefix = `${headerLines.join("\n")}\n\n${gitSection}\n\n${actionsSection}\n\n${conclusionHeader}`;
  const fullCandidate = `${prefix}${rawBody}\n${footer}`;
  if (utf8ByteLength(fullCandidate) <= MAX_TASK_RESULT_DELIVERY_BYTES) {
    return fullCandidate;
  }

  const truncationSuffix = "\n...[末轮结论超出 24 KiB 上游回执预算已截断，完整内容请读取 receiptPath]...";
  const fixedBytes =
    utf8ByteLength(prefix) +
    utf8ByteLength(truncationSuffix) +
    utf8ByteLength(`\n${footer}`);
  const availableBodyBytes = Math.max(0, MAX_TASK_RESULT_DELIVERY_BYTES - fixedBytes);
  const truncatedBody = truncateUtf8Bytes(rawBody, availableBodyBytes);
  const bounded = `${prefix}${truncatedBody}${truncationSuffix}\n${footer}`;
  return utf8ByteLength(bounded) <= MAX_TASK_RESULT_DELIVERY_BYTES
    ? bounded
    : truncateUtf8Bytes(bounded, MAX_TASK_RESULT_DELIVERY_BYTES);
}

export async function buildAndPersistTaskReceipt(input: {
  baseDirectory: string;
  history: AppServerHistoryGateway;
  task: TerminalTask;
  dispatch: TerminalTaskDispatch;
  outcome: TaskDispatchReceiptOutcome;
  error?: { code: string; message: string } | null;
  fallbackFinalText?: string | null;
}): Promise<{ summary: TaskDispatchReceiptSummary; deliveryText: string }> {
  const taskDir = await ensureTaskArtifactDirectory(
    input.baseDirectory,
    input.task.taskId,
  );
  const receiptPath = path.join(
    taskDir,
    `${safePathSegment(input.dispatch.dispatchId)}-receipt.json`,
  );
  const git = await collectWorkspaceGitSnapshot(input.task.cwd);
  const shouldReadTurn =
    input.outcome === "completed" ||
    input.outcome === "turn_failed" ||
    Boolean(input.task.threadId && input.dispatch.turnId);
  const { actions: fullTurnActions, actionsStatus, finalReply } = shouldReadTurn
    ? await collectTurnActionsAndFinalReply({
        history: input.history,
        task: input.task,
        dispatch: input.dispatch,
        fallbackFinalText: input.fallbackFinalText,
      })
    : {
        actions: emptyTurnActions(),
        actionsStatus: "actions_unavailable" as const,
        finalReply: input.fallbackFinalText?.trim() || null,
      };

  const needsDecision = Boolean(finalReply && detectNeedsDecision(finalReply));
  const rawSummaryText =
    finalReply ?? (input.error ? input.error.message : null);
  const finalSummary = rawSummaryText
    ? truncateUtf8Bytes(rawSummaryText, MAX_SUMMARY_FIELD_BYTES)
    : null;
  const completedAt = new Date().toISOString();

  const summary: TaskDispatchReceiptSummary = {
    outcome: input.outcome,
    error: input.error ?? null,
    git,
    actions: {
      editedFiles: [...fullTurnActions.editedFiles],
      commands: fullTurnActions.commands.map((cmd) => ({ ...cmd })),
    },
    actionsStatus,
    needsDecision,
    finalSummary,
    receiptPath,
    completedAt,
  };

  const persistedReceipt = {
    schemaVersion: 1,
    taskId: input.task.taskId,
    dispatchId: input.dispatch.dispatchId,
    provider: input.task.provider,
    goal: input.task.goal,
    cwd: input.task.cwd,
    sourceTerminalSessionId: input.task.sourceTerminalSessionId ?? null,
    terminalSessionId: input.task.terminalSessionId,
    turnId: input.dispatch.turnId,
    briefPath: input.dispatch.briefPath ?? null,
    gitNote: SHARED_WORKSPACE_GIT_COUNT_NOTE,
    ...summary,
    actionsDigest: formatTurnActionsDigest(
      fullTurnActions,
      MAX_RECEIPT_ACTIONS_DIGEST_BYTES,
    ),
    readFiles: fullTurnActions.readFiles,
    finalReply,
  };

  await writePrivateFileAtomic(
    receiptPath,
    `${JSON.stringify(persistedReceipt, null, 2)}\n`,
  );

  const deliveryText = formatTaskResultDeliveryText({
    task: input.task,
    dispatchId: input.dispatch.dispatchId,
    summary,
    fullTurnActions,
    finalReply,
  });

  return { summary, deliveryText };
}
