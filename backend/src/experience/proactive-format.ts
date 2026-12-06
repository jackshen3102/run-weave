import type { ExperienceRecord } from "@runweave/shared/experience";
import {
  isRunweaveSystemUserPrompt,
  RUNWEAVE_TASK_RESULT_PREFIX,
} from "@runweave/shared/terminal/task";

const TASK_READY_BOOTSTRAP_PREFIX = "初始化任务终端。只回复 RW_TASK_READY_";
const TASK_READY_MARKER_RE = /\bRW_TASK_READY_[a-f0-9]+\b/i;
const TASK_DISPATCH_MARKER_LINE_RE =
  /^任务投递标识：rw:[a-f0-9]+\b[^\n]*(?:\r?\n)*/i;
const SCHEDULED_ATTEMPT_MARKER_LINE_RE =
  /^RW_SCHEDULED_ATTEMPT_[0-9a-f-]+\b[^\n]*(?:\r?\n)*/i;
const SCHEDULED_RUN_CONTEXT_BLOCK_RE =
  /<scheduled_run_context>[\s\S]*?<\/scheduled_run_context>\s*/gi;
const CODE_REVIEW_PROMPT_PREFIX_RE =
  /^独立\s*Review\s*本轮冻结的(?:代码|计划)/i;

// Read-only inspection and file-edit tools fail mostly on line/target mismatches; feeding
// their JSON arguments into FTS produces noisy false matches unrelated to runtime errors.
export const NON_EXECUTION_POST_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "read",
  "grep",
  "glob",
  "ls",
  "edit",
  "write",
  "multiedit",
  "notebookedit",
]);

export function extractSearchablePromptQuery(rawQuery: string): string {
  return rawQuery
    .trim()
    .replace(TASK_DISPATCH_MARKER_LINE_RE, "")
    .replace(SCHEDULED_ATTEMPT_MARKER_LINE_RE, "")
    .replace(SCHEDULED_RUN_CONTEXT_BLOCK_RE, "")
    .trim();
}

export function isNoisyProactivePrompt(
  rawQuery: string,
  searchableQuery: string,
): boolean {
  if (
    rawQuery.startsWith(TASK_READY_BOOTSTRAP_PREFIX) ||
    TASK_READY_MARKER_RE.test(rawQuery) ||
    isRunweaveSystemUserPrompt(rawQuery) ||
    rawQuery.startsWith(RUNWEAVE_TASK_RESULT_PREFIX)
  ) {
    return true;
  }
  if (
    CODE_REVIEW_PROMPT_PREFIX_RE.test(searchableQuery) ||
    (searchableQuery.includes("审查编号：") &&
      searchableQuery.includes("只读快照："))
  ) {
    return true;
  }
  // Skip tiny non-diagnostic chitchat ("什么问题", "可以", "hello", etc.).
  if (
    searchableQuery.length < 6 &&
    !/[A-Za-z0-9_.-]{3,}/.test(searchableQuery)
  ) {
    return true;
  }
  return false;
}

export function stringifyBounded(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return "";
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  return raw.length <= maxChars ? raw : raw.slice(0, maxChars);
}

export function extractConciseToolCommand(
  toolInput: unknown,
  maxChars: number,
): string {
  if (toolInput === undefined || toolInput === null) return "";
  if (typeof toolInput === "object" && !Array.isArray(toolInput)) {
    const obj = toolInput as Record<string, unknown>;
    for (const key of ["CommandLine", "command", "cmd", "script"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) {
        return val.trim().slice(0, maxChars);
      }
    }
  }
  if (typeof toolInput === "string") {
    const trimmed = toolInput.trim();
    if (trimmed.startsWith("{")) {
      try {
        return extractConciseToolCommand(JSON.parse(trimmed), maxChars);
      } catch {
        // Fall through to bounded raw string.
      }
    }
    return trimmed.slice(0, maxChars);
  }
  return stringifyBounded(toolInput, maxChars);
}

export function escapeXmlChars(value: string): string {
  return value
    .replaceAll("<", "＜")
    .replaceAll(">", "＞")
    .replace(/\s+/gu, " ")
    .trim();
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const budget = Math.max(0, maxBytes - ellipsisBytes);
  let out = "";
  let used = 0;
  for (const ch of value) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return budget > 0 ? `${out}${ellipsis}` : out;
}

export function formatInjectionEntry(
  r: ExperienceRecord,
  limits: {
    title: number;
    applicability: number;
    check: number;
    avoidItem: number;
    actionItem: number;
    maxItems: number;
  },
): string {
  const commitTag = r.verifiedAtCommit
    ? ` (verifiedAtCommit: ${r.verifiedAtCommit.slice(0, 8)})`
    : "";
  const checkLine = r.checkBeforeApply
    ? `\n  核对要求: ${escapeXmlChars(r.checkBeforeApply).slice(0, limits.check)}`
    : r.anchors?.paths.length
      ? `\n  核对要求: 先核实源码路径 ${escapeXmlChars(r.anchors.paths.slice(0, 2).join(", ")).slice(0, limits.check)}`
      : "";
  return (
    `- [${r.id}@${r.revision.slice(0, 8)}] ${escapeXmlChars(r.title).slice(0, limits.title)}${commitTag}` +
    `\n  适用前提: ${escapeXmlChars(r.applicability).slice(0, limits.applicability)}` +
    checkLine +
    `\n  避坑禁忌: ${r.avoid.slice(0, limits.maxItems).map((x) => escapeXmlChars(x).slice(0, limits.avoidItem)).join("；")}` +
    `\n  建议动作: ${r.actions.slice(0, limits.maxItems).map((x) => escapeXmlChars(x).slice(0, limits.actionItem)).join("；")}`
  );
}

export function formatProactiveInjectionBlock(
  records: ExperienceRecord[],
  header: string,
  byteLimit: number,
): {
  items: Array<{ id: string; revision: string }>;
  formattedBlock: string;
} | null {
  const openTag = `<project-experience-reference advisory="true" non-authoritative="true">\n${header}\n`;
  const closeTag = "\n</project-experience-reference>";
  const blocks: string[] = [];
  const items: Array<{ id: string; revision: string }> = [];
  let currentBytes =
    Buffer.byteLength(openTag, "utf8") + Buffer.byteLength(closeTag, "utf8");

  for (const r of records.slice(0, 2)) {
    const remainingBytes = byteLimit - currentBytes;
    let entry = formatInjectionEntry(r, {
      title: 100,
      applicability: 160,
      check: 140,
      avoidItem: 120,
      actionItem: 120,
      maxItems: 2,
    });
    let entryBytes = Buffer.byteLength(`${entry}\n`, "utf8");
    if (entryBytes > remainingBytes) {
      if (blocks.length > 0) break;
      // Never silently drop the #1 ranked match solely because dense UTF-8 text exceeds budget.
      for (const compact of [
        { title: 72, applicability: 100, check: 100, avoidItem: 75, actionItem: 75, maxItems: 2 },
        { title: 64, applicability: 80, check: 80, avoidItem: 72, actionItem: 72, maxItems: 1 },
      ]) {
        entry = formatInjectionEntry(r, compact);
        entryBytes = Buffer.byteLength(`${entry}\n`, "utf8");
        if (entryBytes <= remainingBytes) break;
      }
      if (entryBytes > remainingBytes) {
        entry = truncateUtf8(entry, Math.max(0, remainingBytes - 1));
        entryBytes = Buffer.byteLength(`${entry}\n`, "utf8");
      }
      if (!entry || entryBytes > remainingBytes) break;
    }
    blocks.push(entry);
    items.push({ id: r.id, revision: r.revision });
    currentBytes += entryBytes;
  }

  if (items.length === 0) return null;
  return {
    items,
    formattedBlock: `${openTag}${blocks.join("\n")}${closeTag}`,
  };
}
