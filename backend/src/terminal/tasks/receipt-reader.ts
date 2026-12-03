import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { ConversationTurnActions } from "@runweave/shared/terminal/conversation";
import type {
  TaskDispatchReceiptDetail,
  TaskDispatchReceiptSummary,
  TerminalTask,
  TerminalTaskDispatch,
} from "@runweave/shared/terminal/task";
import { formatTurnActionsDigest } from "../application/turn-actions-digest";
import { TerminalTaskError } from "./contracts";
import {
  formatTaskResultDeliveryText,
  MAX_RECEIPT_ACTIONS_DIGEST_BYTES,
  safePathSegment,
  SHARED_WORKSPACE_GIT_COUNT_NOTE,
} from "./receipt";

function isErrnoWithCode(error: unknown, code: string): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === code,
  );
}

function buildFallbackReceiptDetail(
  task: TerminalTask,
  dispatch: TerminalTaskDispatch,
  summary: TaskDispatchReceiptSummary,
): TaskDispatchReceiptDetail {
  const fullTurnActions: ConversationTurnActions = {
    editedFiles: [...summary.actions.editedFiles],
    readFiles: [],
    commands: summary.actions.commands.map((cmd) => ({ ...cmd })),
  };
  const actionsDigest = formatTurnActionsDigest(
    fullTurnActions,
    MAX_RECEIPT_ACTIONS_DIGEST_BYTES,
  );
  const finalReply = summary.finalSummary ?? null;
  const deliveryText = formatTaskResultDeliveryText({
    task,
    dispatchId: dispatch.dispatchId,
    summary,
    fullTurnActions,
    finalReply,
  });
  return {
    taskId: task.taskId,
    dispatchId: dispatch.dispatchId,
    provider: task.provider,
    goal: task.goal,
    cwd: task.cwd,
    sourceTerminalSessionId: task.sourceTerminalSessionId ?? null,
    terminalSessionId: task.terminalSessionId,
    turnId: dispatch.turnId,
    briefPath: dispatch.briefPath ?? null,
    gitNote: SHARED_WORKSPACE_GIT_COUNT_NOTE,
    summary,
    actionsDigest,
    readFiles: [],
    finalReply,
    deliveryText,
  };
}

export async function readPersistedTaskReceipt(
  baseDirectory: string,
  task: TerminalTask,
  dispatch: TerminalTaskDispatch,
): Promise<TaskDispatchReceiptDetail> {
  const summary = dispatch.sourceDelivery?.receipt;
  if (!summary) {
    throw new TerminalTaskError(
      404,
      "receipt_not_found",
      "该派发尚未落盘可读取的回执文件",
    );
  }

  let resolvedBase: string;
  try {
    resolvedBase = await realpath(baseDirectory);
  } catch (error) {
    if (isErrnoWithCode(error, "ENOENT")) {
      return buildFallbackReceiptDetail(task, dispatch, summary);
    }
    throw error;
  }

  const expectedTaskDir = path.join(resolvedBase, safePathSegment(task.taskId));
  const expectedPath = path.join(
    expectedTaskDir,
    `${safePathSegment(dispatch.dispatchId)}-receipt.json`,
  );
  const candidatePath = summary.receiptPath
    ? path.resolve(summary.receiptPath)
    : expectedPath;

  const relativeToBase = path.relative(resolvedBase, candidatePath);
  if (
    relativeToBase.startsWith("..") ||
    path.isAbsolute(relativeToBase) ||
    candidatePath !== path.resolve(expectedPath)
  ) {
    throw new TerminalTaskError(
      400,
      "receipt_not_found",
      "回执文件路径超出任务产物安全目录",
    );
  }

  let resolvedTaskDir: string;
  try {
    const dirStat = await lstat(expectedTaskDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new TerminalTaskError(
        400,
        "receipt_not_found",
        "任务产物目录不可为符号链接",
      );
    }
    resolvedTaskDir = await realpath(expectedTaskDir);
  } catch (error) {
    if (error instanceof TerminalTaskError) throw error;
    if (isErrnoWithCode(error, "ENOENT")) {
      return buildFallbackReceiptDetail(task, dispatch, summary);
    }
    throw error;
  }

  let rawText: string;
  try {
    const fileStat = await lstat(candidatePath);
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
      throw new TerminalTaskError(
        400,
        "receipt_not_found",
        "回执文件不可为符号链接",
      );
    }
    const resolvedFilePath = await realpath(candidatePath);
    const relativeToTaskDir = path.relative(resolvedTaskDir, resolvedFilePath);
    if (
      relativeToTaskDir.startsWith("..") ||
      path.isAbsolute(relativeToTaskDir)
    ) {
      throw new TerminalTaskError(
        400,
        "receipt_not_found",
        "回执文件真实路径超出任务产物安全目录",
      );
    }
    rawText = await readFile(resolvedFilePath, "utf8");
  } catch (error) {
    if (error instanceof TerminalTaskError) throw error;
    if (isErrnoWithCode(error, "ENOENT")) {
      return buildFallbackReceiptDetail(task, dispatch, summary);
    }
    throw error;
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawText) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return buildFallbackReceiptDetail(task, dispatch, summary);
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return buildFallbackReceiptDetail(task, dispatch, summary);
  }

  const readFiles = Array.isArray(parsed.readFiles)
    ? parsed.readFiles.filter((item): item is string => typeof item === "string")
    : [];
  const finalReply =
    typeof parsed.finalReply === "string"
      ? parsed.finalReply
      : summary.finalSummary ?? null;
  const fullTurnActions: ConversationTurnActions = {
    editedFiles: [...summary.actions.editedFiles],
    readFiles,
    commands: summary.actions.commands.map((cmd) => ({ ...cmd })),
  };
  const actionsDigest =
    typeof parsed.actionsDigest === "string"
      ? parsed.actionsDigest
      : formatTurnActionsDigest(
          fullTurnActions,
          MAX_RECEIPT_ACTIONS_DIGEST_BYTES,
        );
  const gitNote =
    typeof parsed.gitNote === "string"
      ? parsed.gitNote
      : SHARED_WORKSPACE_GIT_COUNT_NOTE;
  const deliveryText = formatTaskResultDeliveryText({
    task,
    dispatchId: dispatch.dispatchId,
    summary,
    fullTurnActions,
    finalReply,
  });

  return {
    taskId: task.taskId,
    dispatchId: dispatch.dispatchId,
    provider: task.provider,
    goal: typeof parsed.goal === "string" ? parsed.goal : task.goal,
    cwd: typeof parsed.cwd === "string" ? parsed.cwd : task.cwd,
    sourceTerminalSessionId:
      typeof parsed.sourceTerminalSessionId === "string"
        ? parsed.sourceTerminalSessionId
        : task.sourceTerminalSessionId ?? null,
    terminalSessionId:
      typeof parsed.terminalSessionId === "string"
        ? parsed.terminalSessionId
        : task.terminalSessionId,
    turnId:
      typeof parsed.turnId === "string" ? parsed.turnId : dispatch.turnId,
    briefPath:
      typeof parsed.briefPath === "string"
        ? parsed.briefPath
        : dispatch.briefPath ?? null,
    gitNote,
    summary,
    actionsDigest,
    readFiles,
    finalReply,
    deliveryText,
  };
}
