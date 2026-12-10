import type { ExperienceRecord } from "@runweave/shared/experience";
import type { LearningFact } from "./learning-source";

function terms(text: string): Set<string> {
  const result = new Set<string>();
  const normalized = text.normalize("NFKC").toLowerCase();
  for (const segment of normalized.split(/(\p{Script=Han}+)/u)) {
    if (/^\p{Script=Han}+$/u.test(segment)) {
      const characters = [...segment];
      for (let index = 0; index < characters.length - 1; index++)
        result.add(characters[index]! + characters[index + 1]!);
    } else {
      for (const word of segment.match(/[\p{L}\p{N}]+/gu) ?? [])
        if (word.length >= 2) result.add(word);
    }
  }
  return result;
}

/** Background comparison candidates, never permission to merge or revive a record. */
export function selectLearningBaseline(
  records: ExperienceRecord[],
  facts: LearningFact[],
): ExperienceRecord[] {
  const query = new Set(facts.flatMap((fact) => [...terms(fact.text)]));
  const documents = records.map((record) => ({
    record,
    topic: terms([record.title, ...record.triggers.flat()].join("\n")),
    context: terms([record.applicability, ...record.actions].join("\n")),
  }));
  const frequency = new Map<string, number>();
  for (const document of documents)
    for (const term of new Set([...document.topic, ...document.context]))
      frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const weight = (term: string) =>
    Math.log(1 + records.length / (frequency.get(term) ?? 1));
  const scoreTerms = (words: Set<string>) => {
    let score = 0;
    for (const word of words) if (query.has(word)) score += weight(word);
    return score / Math.sqrt(Math.max(1, words.size));
  };
  return documents
    .map(({ record, topic, context }) => ({
      record,
      score: 3 * scoreTerms(topic) + scoreTerms(context),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id))
    .slice(0, 50)
    .map(({ record }) => record);
}

const STATIC_OR_EDIT_TOOLS = new Set([
  "read_file",
  "view_file",
  "grep_search",
  "find_by_name",
  "list_dir",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "update_steps",
  "todo_write",
  "ask_question",
  "request_user_input",
  "functions.request_user_input",
  "read",
  "grep",
  "glob",
  "ls",
  "edit",
  "write",
  "multiedit",
  "notebookedit",
]);

const ERROR_OR_FRICTION_SIGNAL =
  /(?:\b(?:error|exception|failed|failure|fatal|panic|timeout|timed\s+out|denied|mismatch|conflict|rejected|enoent|eacces|eaddrinuse|econnrefused|econnreset|err_[a-z0-9_]+|sqlite_[a-z0-9_]+|assertionerror|typeerror|syntaxerror)\b|exit[\s_-]*code\s*[:=]?\s*[1-9]\d*|"isError"\s*:\s*true|报错|失败|异常|冲突|超时|拒绝|不匹配|未通过)/iu;

const DIAGNOSTIC_INTENT_SIGNAL =
  /(?:为什么|怎么(?:办|处理|恢复|解决|排查|定位)|排查|定位|根因|复现|避坑|坑点|注意事项|经验|踩坑|原因|故障|卡死|不通|失效|diagnos|troubleshoot|root\s*cause|workaround|pitfall|reproduc|investigat|why\s+(?:did|does|is))/iu;

function extractShellCommandString(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ["CommandLine", "command", "cmd"]) {
      if (typeof parsed[key] === "string") return parsed[key] as string;
    }
  } catch {
    // Plain command text.
  }
  return trimmed;
}

function isReadOnlyShellInspection(rawText: string): boolean {
  const command = extractShellCommandString(rawText).trim();
  if (!command) return true;
  const segments = command
    .split(/&&|\|\||;|\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length === 0) return true;
  return segments.every((seg) =>
    /^[\s"']*(?:cat|sed|head|tail|rg|grep|egrep|fgrep|ls|find|wc|pwd|stat|nl|echo|git\s+(?:grep|log|show|diff|status|rev-parse|branch|ls-files))\b/iu.test(
      seg,
    ),
  );
}

/**
 * Local <1ms pre-filter before spawning a background Agy/Codex LLM process.
 * Skips pure Q&A / code-reading turns, single routine commands, and clean 1-shot
 * UI/copy edits that hit zero errors and carry no diagnostic/verification signal.
 */
export function hasWorthwhileLearningSignal(
  facts: readonly LearningFact[],
  segmented: boolean,
): boolean {
  if (segmented) return true;

  const requestsByToolUseId = new Map<string, LearningFact>();
  for (const fact of facts) {
    if (fact.kind === "agent.tool.requested" && fact.toolUseId) {
      requestsByToolUseId.set(fact.toolUseId, fact);
    }
  }

  const READONLY_REVIEW_SESSION_RE = /(?:^|[/\\])terminal-code-reviews[/\\]/iu;
  let totalPairs = 0;
  let runtimeExecutionPairs = 0;
  let readonlyReviewPairs = 0;
  let sawErrorOrFriction = false;

  for (const fact of facts) {
    if (
      fact.kind !== "agent.tool.completed" ||
      fact.omittedImageContent ||
      !fact.toolUseId
    ) {
      continue;
    }
    const req = requestsByToolUseId.get(fact.toolUseId);
    if (!req) continue;
    totalPairs++;

    if (
      READONLY_REVIEW_SESSION_RE.test(req.text) ||
      READONLY_REVIEW_SESSION_RE.test(fact.text)
    ) {
      readonlyReviewPairs++;
    }

    if (ERROR_OR_FRICTION_SIGNAL.test(fact.text)) {
      sawErrorOrFriction = true;
    }

    const tool = (fact.toolName ?? req.toolName ?? "").trim().toLowerCase();
    if (STATIC_OR_EDIT_TOOLS.has(tool)) continue;
    if (
      (tool === "bash" ||
        tool === "run_command" ||
        tool === "exec_command" ||
        tool === "shell") &&
      isReadOnlyShellInspection(req.text)
    ) {
      continue;
    }
    runtimeExecutionPairs++;
  }

  // Skip read-only code-review snapshot runs so reviewer probes never enqueue low-signal memos.
  if (totalPairs > 0 && readonlyReviewPairs === totalPairs) {
    return false;
  }
  if (runtimeExecutionPairs === 0 && !sawErrorOrFriction) {
    return false;
  }
  if (sawErrorOrFriction && (runtimeExecutionPairs >= 1 || totalPairs >= 2)) {
    return true;
  }

  const sawDiagnosticIntent = facts.some(
    (f) =>
      (f.kind === "user.query.submit_requested" ||
        f.kind === "agent.response.observed") &&
      DIAGNOSTIC_INTENT_SIGNAL.test(f.text),
  );
  // Require explicit error/friction OR explicit diagnostic intent; smooth routine multi-command
  // runs with zero errors produce one-off verification memos rather than reusable failure rules.
  return runtimeExecutionPairs >= 1 && totalPairs >= 2 && sawDiagnosticIntent;
}
