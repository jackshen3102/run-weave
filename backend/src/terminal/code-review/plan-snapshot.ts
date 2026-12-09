import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import {
  deriveCodeReviewBlockKind,
  PLAN_REVIEW_MAX_FILES,
  type CodeReviewSnapshot,
  type CodeReviewSnapshotEntry,
  type PlanReviewCandidatesResponse,
} from "@runweave/shared/terminal/code-review";
import type { TerminalSessionCreationOptions } from "../application/create-session";
import { readTerminalConversation } from "../application/conversation";
import { detectPlanFiles } from "../application/handoff-plan-files";
import type { TerminalSessionManager } from "../manager/manager";
import { readSourceBinding } from "./delivery";
import { reviewDigest } from "./snapshot";
import { CodeReviewError, type CodeReviewStore, type ReviewRecord } from "./store";

const MAX_PLAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PLAN_TOTAL_BYTES = 8 * 1024 * 1024;

function isWithinRoot(root: string, target: string): boolean {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target !== root && target.startsWith(prefix);
}

function statSignature(stat: Awaited<ReturnType<typeof lstat>>): string {
  return reviewDigest([stat.mode, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export async function validatePlanReviewPaths(
  rootPath: string,
  rawPaths: readonly string[],
): Promise<{ rootReal: string; relativePaths: string[] }> {
  if (!rawPaths.length) {
    throw new CodeReviewError(400, "invalid_plan_files", "请至少选择一份 Markdown 计划文件");
  }
  if (rawPaths.length > PLAN_REVIEW_MAX_FILES) {
    throw new CodeReviewError(
      400,
      "invalid_plan_files",
      `单次计划 Review 最多支持 ${PLAN_REVIEW_MAX_FILES} 份 Markdown 文件`,
    );
  }
  const rootReal = await realpath(rootPath).catch(() => {
    throw new CodeReviewError(400, "workspace_unavailable", "工作区路径无效");
  });

  const normalized = new Set<string>();
  for (const rawPath of rawPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes("\0")) {
      throw new CodeReviewError(400, "invalid_plan_files", "计划文件路径无效");
    }
    if (path.isAbsolute(trimmed)) {
      throw new CodeReviewError(403, "invalid_plan_files", "计划文件路径必须为当前工作区内的相对路径");
    }
    if (!trimmed.toLowerCase().endsWith(".md")) {
      throw new CodeReviewError(400, "invalid_plan_files", `计划 Review 仅支持 Markdown（.md）文件：${trimmed}`);
    }
    const resolved = path.resolve(rootReal, trimmed);
    if (!isWithinRoot(rootReal, resolved)) {
      throw new CodeReviewError(403, "invalid_plan_files", "计划文件路径不能越出当前工作区");
    }
    let real: string;
    try {
      real = await realpath(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new CodeReviewError(400, "invalid_plan_files", `计划文件不存在：${trimmed}`);
      }
      throw new CodeReviewError(400, "invalid_plan_files", `无法读取计划文件：${trimmed}`);
    }
    if (!isWithinRoot(rootReal, real)) {
      throw new CodeReviewError(403, "invalid_plan_files", "计划文件路径不能指向当前工作区之外");
    }
    const rel = path.relative(rootReal, real).split(path.sep).join("/");
    if (!rel.toLowerCase().endsWith(".md")) {
      throw new CodeReviewError(400, "invalid_plan_files", `计划 Review 仅支持 Markdown（.md）文件：${trimmed}`);
    }
    const info = await lstat(real).catch(() => null);
    if (!info?.isFile()) {
      throw new CodeReviewError(400, "invalid_plan_files", `计划路径不是普通文件：${trimmed}`);
    }
    normalized.add(rel);
  }

  const relativePaths = [...normalized].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { rootReal, relativePaths };
}

async function readPlanEntriesOnce(
  rootReal: string,
  relativePaths: readonly string[],
): Promise<{ stable: boolean; entries: CodeReviewSnapshotEntry[]; fingerprint: string }> {
  let stable = true;
  let totalBytes = 0;
  const entries: CodeReviewSnapshotEntry[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: true });

  for (const relativePath of relativePaths) {
    const resolved = path.resolve(rootReal, relativePath);
    const real = await realpath(resolved);
    if (!isWithinRoot(rootReal, real)) {
      throw new CodeReviewError(403, "invalid_plan_files", `计划文件越出当前工作区：${relativePath}`);
    }
    const before = await lstat(real);
    if (!before.isFile()) {
      throw new CodeReviewError(400, "invalid_plan_files", `计划路径不是普通文件：${relativePath}`);
    }
    if (before.size > MAX_PLAN_FILE_BYTES) {
      throw new CodeReviewError(
        422,
        "invalid_plan_files",
        `计划文件超过单文件 2 MiB 上限：${relativePath}`,
      );
    }
    const bytes = await readFile(real);
    const after = await lstat(real);
    stable &&= statSignature(before) === statSignature(after) && bytes.length === before.size;
    totalBytes += bytes.length;
    if (totalBytes > MAX_PLAN_TOTAL_BYTES) {
      throw new CodeReviewError(422, "invalid_plan_files", "所选计划文件总大小超过 8 MiB 上限");
    }
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      throw new CodeReviewError(422, "invalid_plan_files", `计划文件不是有效的 UTF-8 文本：${relativePath}`);
    }
    entries.push({
      path: relativePath,
      status: "modified",
      changeKind: "plan",
      old: {
        source: "working",
        path: relativePath,
        state: "missing",
        content: null,
        stamp: "plan_snapshot",
      },
      new: {
        source: "working",
        path: relativePath,
        state: "ready",
        contentKind: "text",
        content: text,
        stamp: sha256Text(text),
      },
      omission: null,
    });
  }

  const fingerprint = reviewDigest({ head: null, rootPath: rootReal, entries });
  return { stable, entries, fingerprint };
}

export async function capturePlanReviewSnapshot(
  rootPath: string,
  rawPaths: readonly string[],
): Promise<CodeReviewSnapshot> {
  const { rootReal, relativePaths } = await validatePlanReviewPaths(rootPath, rawPaths);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const first = await readPlanEntriesOnce(rootReal, relativePaths);
    const second = await readPlanEntriesOnce(rootReal, relativePaths);
    if (!first.stable || !second.stable || first.fingerprint !== second.fingerprint) {
      continue;
    }
    return {
      schemaVersion: 1,
      kind: "plan",
      snapshotId: randomUUID(),
      head: null,
      rootPath: rootReal,
      fingerprint: first.fingerprint,
      capturedAt: new Date().toISOString(),
      entries: first.entries,
      omissions: [],
    };
  }
  throw new CodeReviewError(409, "snapshot_unstable", "捕获期间计划文件持续变化，请稍后重试");
}

/** Lightweight live check against disk; returns null if any frozen file is missing, unreadable, or escaped. */
export async function computeCurrentPlanFingerprint(
  rootPath: string,
  canonicalPaths: readonly string[],
): Promise<string | null> {
  try {
    const rootReal = await realpath(rootPath);
    const result = await readPlanEntriesOnce(rootReal, canonicalPaths);
    return result.stable ? result.fingerprint : null;
  } catch {
    return null;
  }
}

export async function listTerminalPlanReviewCandidates(
  manager: TerminalSessionManager,
  options: TerminalSessionCreationOptions,
  terminalId: string,
): Promise<PlanReviewCandidatesResponse> {
  let source;
  try {
    source = readSourceBinding(manager, terminalId);
  } catch (error) {
    throw new CodeReviewError(409, "target_changed", String(error));
  }
  let rootPath: string;
  try {
    rootPath = await realpath(source.rootPath);
  } catch {
    throw new CodeReviewError(400, "workspace_unavailable", "工作区路径无效");
  }
  let conversationText = "";
  try {
    const panelId = manager.getPanelWorkspace(terminalId)?.activePanelId;
    const conversation = await readTerminalConversation(
      manager,
      terminalId,
      { panelId: panelId && panelId !== "default" ? panelId : undefined, handoffCwd: rootPath },
      AbortSignal.timeout(5_000),
      options.tmuxService,
    );
    if (conversation.availability === "available") {
      conversationText = conversation.turns
        .flatMap((turn) => turn.messages)
        .map((message) => message.text)
        .join("\n");
    }
  } catch {
    // Clean or fresh terminals without an active conversation still discover recent plans.
  }
  const candidates = await detectPlanFiles(rootPath, conversationText);
  return { projectId: source.projectId, rootPath, candidates };
}

export async function findStalePlanReviewRecords(
  store: CodeReviewStore,
  records: readonly ReviewRecord[],
): Promise<Array<{ record: ReviewRecord; downgradePassed: boolean }>> {
  const staleTargets: Array<{ record: ReviewRecord; downgradePassed: boolean }> = [];
  const allRecords = [...store.records.values()];
  for (const record of records) {
    if ((record.run.kind ?? "code") !== "plan" || !record.snapshotId || !record.run.reportId) continue;
    const planPaths = record.run.planFilePaths;
    if (!planPaths?.length) continue;
    const latestInCase = [...allRecords]
      .reverse()
      .find((item) => item.run.caseId === record.run.caseId);
    const canDowngradePassed = latestInCase === record && record.run.caseStatus === "passed";
    if (record.run.stale && !canDowngradePassed) continue;
    let expectedFingerprint = record.snapshotFingerprint ?? null;
    if (!expectedFingerprint) {
      expectedFingerprint = await store
        .snapshot(record.run.reviewId)
        .then((snap) => snap.fingerprint)
        .catch(() => null);
      if (expectedFingerprint) record.snapshotFingerprint = expectedFingerprint;
    }
    if (!expectedFingerprint) continue;
    const currentFingerprint = await computeCurrentPlanFingerprint(record.source.rootPath, planPaths);
    if (currentFingerprint !== expectedFingerprint) {
      staleTargets.push({ record, downgradePassed: canDowngradePassed });
    }
  }
  return staleTargets;
}

export function applyStalePlanReviewUpdates(
  allRecords: Iterable<ReviewRecord>,
  staleTargets: ReadonlyArray<{ record: ReviewRecord; downgradePassed: boolean }>,
): boolean {
  const snapshotRecords = [...allRecords];
  let dirty = false;
  for (const { record, downgradePassed } of staleTargets) {
    if (!record.run.stale) {
      record.run.stale = true;
      dirty = true;
    }
    if (!downgradePassed) continue;
    const latestInCase = [...snapshotRecords]
      .reverse()
      .find((item) => item.run.caseId === record.run.caseId);
    if (latestInCase !== record || record.run.caseStatus !== "passed") continue;
    for (const item of snapshotRecords) {
      if (item.run.caseId === record.run.caseId && item.run.caseStatus === "passed") {
        item.run.caseStatus = "open";
      }
    }
    if (!record.run.error) {
      record.run.error = {
        code: "review_stale",
        message: "计划在审查后已修改，旧报告仅对应发审时版本，不能作为当前版本通过",
      };
    }
    const blockKind = deriveCodeReviewBlockKind(record.run);
    if (blockKind) record.run.blockKind = blockKind;
    else delete record.run.blockKind;
    record.run.updatedAt = new Date().toISOString();
    dirty = true;
  }
  return dirty;
}
