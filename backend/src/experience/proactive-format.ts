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
const PLAN_EXECUTION_TEMPLATE_RE =
  /^计划文件：[\s\S]*(?:按计划在当前项目目录开始实施|完成后置要求（独立代码\s*Review）)/u;
const SUIJI_WORKER_DISPATCH_RE =
  /^你是随记夜间自动执行\s*Worker\b|^##\s*派发元数据\b/mu;
const PASTED_REVIEW_FINDING_RE =
  /^P[0-3]\s*(?:严重|高|中|低|阻断)\b/u;
const ROUTINE_SINGLE_REPO_PR_SKILL_RE =
  /^(?:(?:\$toolkit:|\/toolkit:)github-pr|调用\s*github-pr\s*技能)$/iu;
const SHORT_DIAGNOSTIC_SIGNAL_RE =
  /(?:报错|失败|异常|不通|打不开|卡死|超时|冲突|缺失|为什么|怎么|排查|修复|故障|问题|没继续|未继续|error|fail|timeout|404|403|409|500)/iu;
const READONLY_REVIEW_PATH_RE = /(?:^|[/\\])terminal-code-reviews[/\\]/iu;
const READONLY_PROBE_SEGMENT_RE =
  /^[\s"']*(?:(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*)(?:cat|sed|head|tail|rg|grep|egrep|fgrep|ls|find|wc|pwd|stat|nl|echo|pgrep|ps|which|git\s+(?:grep|log|show|diff|status|rev-parse|branch|ls-files)|xcrun\s+devicectl\s+device\s+info|[a-z0-9_.-]+\s+--help)\b/iu;
const STRONG_TOOL_ERROR_OUTPUT_RE =
  /(?:\b(?:[A-Z][A-Za-z]*(?:Error|Exception):|error(?:\[E\d+\])?:\s*(?!null\b|undefined\b|false\b|none\b|0\b|""|''|\[\]|\{\})\S|fatal:\s*\S|panic:\s*\S|Traceback\s+\(most\s+recent\s+call\s+last\))|\b(?:error\s+TS\d+|ERR_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|E(?:404|403|409|500|ADDRINUSE|CONNREFUSED|CONNRESET|TIMEDOUT|ACCES|PERM|ISDIR|NOTDIR)|[a-z][a-z0-9]*(?:_[a-z0-9]+)+_(?:failed|error|timeout|denied|unavailable|untrusted|incompatible|mismatch|invalid|blocked|busy|conflict|expired|rejected|unconfirmed)|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|FATAL|npm\s+error|Command\s+not\s+found|spawn\s+ENOENT|Transform\s+failed|HOST_PROTOCOL_INCOMPATIBLE|SERVER_DATA_INCOMPATIBLE|SSH_GSSAPI_AUTH_FAILED|Cannot\s+open\s+file|Cannot\s+find\s+(?:package|module)|Permission\s+denied|Protocol\s+error|configuration:check|failed\s+with\s+\d+\s+error)\b|报错|失败|异常|退出\s*255|拒绝|超时|不兼容|断线|查不到|未就绪)/iu;
const AGY_META_HEADER_LINE_RE =
  /^(?:Created At:|Completed At:|Command exited with code \d+\.?|Command output:|Warning: truncated output|Total output lines:)/iu;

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
      searchableQuery.includes("只读快照：")) ||
    PLAN_EXECUTION_TEMPLATE_RE.test(searchableQuery) ||
    SUIJI_WORKER_DISPATCH_RE.test(searchableQuery) ||
    PASTED_REVIEW_FINDING_RE.test(searchableQuery) ||
    ROUTINE_SINGLE_REPO_PR_SKILL_RE.test(searchableQuery)
  ) {
    return true;
  }
  // Skip tiny non-diagnostic chitchat ("什么问题", "可以", "总模拟器验证", "hello", etc.).
  if (
    searchableQuery.length < 6 &&
    !/[A-Za-z0-9_.-]{3,}/.test(searchableQuery)
  ) {
    return true;
  }
  if (
    searchableQuery.length <= 8 &&
    !/[A-Za-z0-9_.-]{3,}/.test(searchableQuery) &&
    !SHORT_DIAGNOSTIC_SIGNAL_RE.test(searchableQuery)
  ) {
    return true;
  }
  return false;
}

export function isReadOnlyReviewWorkspaceContext(
  cwd: string | undefined,
  command: string,
  output: string,
): boolean {
  return (
    (Boolean(cwd) && READONLY_REVIEW_PATH_RE.test(cwd!)) ||
    READONLY_REVIEW_PATH_RE.test(command) ||
    READONLY_REVIEW_PATH_RE.test(output)
  );
}

/**
 * Filter non-failure shell inspections (cat/rg/ls/nl/pgrep/--help, 0-match greps,
 * truncated README/source dumps, or inline read/edit scripts without error traces)
 * so ordinary command exits never flood FTS with repo keywords.
 */
export function isNonFailureToolProbe(command: string, output: string): boolean {
  const cmd = command.trim();
  const out = output.trim();

  // Check if command consists purely of read-only inspection/search segments (split on &&, ||, ;, |, newline).
  if (cmd) {
    const segments = cmd
      .split(/&&|\|\||;|\||\n/u)
      .map((part) => part.trim())
      .filter(Boolean);
    if (
      segments.length > 0 &&
      segments.every((seg) => READONLY_PROBE_SEGMENT_RE.test(seg))
    ) {
      return true;
    }
  }

  // Filter outputs that lack any real runtime/build error cue (e.g. "0 matches", "PASS ...",
  // truncated README/code dumps, or inline python file-edit/sqlite inspection output).
  if (!STRONG_TOOL_ERROR_OUTPUT_RE.test(out) && !STRONG_TOOL_ERROR_OUTPUT_RE.test(cmd)) {
    return true;
  }
  return false;
}

/**
 * Build a concise, error-focused search query for PostToolUse failures by stripping
 * Agy timestamp wrappers and keeping command + error-bearing lines.
 */
export function extractToolFailureSearchQuery(
  toolName: string,
  command: string,
  output: string,
): string {
  const cleanedLines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !AGY_META_HEADER_LINE_RE.test(line));
  const errorLines = cleanedLines.filter((line) =>
    STRONG_TOOL_ERROR_OUTPUT_RE.test(line),
  );
  const selectedOutput = (errorLines.length > 0 ? errorLines : cleanedLines)
    .slice(0, 8)
    .join("\n")
    .slice(0, 600);
  return [toolName, command.slice(0, 160), selectedOutput]
    .filter(Boolean)
    .join("\n")
    .trim();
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
