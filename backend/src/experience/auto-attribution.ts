import { randomUUID } from "node:crypto";
import type {
  ExperienceFeedback,
  ExperienceRecord,
} from "@runweave/shared/experience";
import type { ConversationTurnActions } from "@runweave/shared/terminal/conversation";
import { recordToFtsRow } from "./fts-index";
import { withExperienceStore } from "./storage";

const AUTO_FAILURE_INVALIDATION_THRESHOLD = 2;
export const AUTO_ATTRIBUTION_WINDOW_MS = 15 * 60_000;

const TRIVIAL_PROBE_COMMAND_RE =
  /^\s*(?:rg|grep|egrep|fgrep|test\s+-[a-z]|ls|cat|head|tail|wc|find|which|pwd|echo|uname|date|whoami|id|env|true|printenv|stat|nl|sed|pgrep|ps|git\s+(?:status|log|show|branch|rev-parse|ls-files|diff|remote|tag|describe|config\s+(?:--get|--get-all|--list|-l))\b|(?:node|npm|pnpm|yarn|python3?|go|cargo|swift|rustc|tsc)\s+(?:-v|-V|--version|version)\s*$)/i;

const GENERIC_SHELL_SIGNATURE_STOPWORDS = new Set([
  "env",
  "bash",
  "zsh",
  "sh",
  "cd",
  "set",
  "export",
  "exec",
  "dlx",
  "run",
  "start",
  "test",
  "check",
  "true",
  "false",
  "dir",
  "filter",
  "json",
  "mode",
  "suite",
  "node",
  "python",
  "python3",
  "pnpm",
  "npm",
  "npx",
  "yarn",
  "tsx",
  "git",
  "gh",
  "rw",
  "cargo",
  "swift",
  "go",
  "docker",
  "kubectl",
  "xcrun",
  "xcodebuild",
  "playwright",
  "agent-device",
  "curl",
  "ssh",
  "terminal",
  "browser",
  "experience",
  "server",
]);

const SUBCOMMAND_CLI_HEADS = new Set([
  "git",
  "gh",
  "rw",
  "pnpm",
  "npm",
  "yarn",
  "cargo",
  "swift",
  "go",
  "docker",
  "kubectl",
  "xcrun",
  "xcodebuild",
]);

// Forwarding subcommands that must bind with the following target script/command
// (e.g. "npm:run:build" vs "npm:run:lint", never a bare shared "npm:run").
const FORWARDING_SUBCOMMANDS = new Set([
  "run",
  "exec",
  "dlx",
  "x",
  "terminal",
  "browser",
  "experience",
  "server",
]);

const INTERPRETER_TARGETS = new Set(["tsx", "node", "python", "python3", "bash", "sh", "zsh"]);

const VALUE_TAKING_SCOPE_FLAG_RE =
  /(?:^|\s)(?:--filter|-F|--dir|-C|--cwd|--prefix|-w|--workspace)\s+(?:"[^"]*"|'[^']*'|[^\s]+)/giu;

const SHELL_SETUP_SEGMENT_RE = /^\s*(?:cd|export|set|unset|umask)\b/i;

export function isTrivialProbeCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const segments = trimmed
    .split(/&&|\|\||;|\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every((seg) => {
    const cleaned = seg.replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/u, "");
    return TRIVIAL_PROBE_COMMAND_RE.test(cleaned);
  });
}

function extractSingleSegmentSignatureTokens(targetCommand: string): Set<string> {
  const out = new Set<string>();
  const cleaned = targetCommand
    .replace(/\b[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)/gu, " ")
    .replace(VALUE_TAKING_SCOPE_FLAG_RE, " ")
    .replace(/(?:^|\s)--?[a-z0-9_-]+(?:=[^\s]+)?/giu, " ");
  const rawWords = (cleaned.match(/[A-Za-z0-9_.:/@-]{2,80}/gu) ?? []).map((raw) => {
    const base = raw.split("/").pop() ?? raw;
    return base.toLowerCase().replace(/^['"`]+|['"`]+$/gu, "");
  });
  // Bind subcommand CLIs as "<cli>:<subcommand>" (or "<cli>:<forwarder>:<target>")
  // so sharing only "git", "npm run", or "pnpm exec tsx" never matches unrelated targets.
  if (rawWords.length >= 2 && SUBCOMMAND_CLI_HEADS.has(rawWords[0]!)) {
    const head = rawWords[0]!;
    const sub = rawWords[1]!;
    if (FORWARDING_SUBCOMMANDS.has(sub)) {
      const target = rawWords[2];
      if (target && INTERPRETER_TARGETS.has(target)) {
        const script = rawWords[3];
        if (script && script.length >= 2 && !/^\d+$/.test(script)) {
          out.add(`${head}:${sub}:${target}:${script}`);
        }
      } else if (target && target.length >= 2 && !/^\d+$/.test(target)) {
        out.add(`${head}:${sub}:${target}`);
      }
    } else if (sub.length >= 2 && !/^\d+$/.test(sub)) {
      out.add(`${head}:${sub}`);
    }
  }
  for (const normalized of rawWords) {
    if (normalized.length < 3) continue;
    if (/^\d+$/.test(normalized)) continue;
    if (GENERIC_SHELL_SIGNATURE_STOPWORDS.has(normalized)) continue;
    out.add(normalized);
  }
  return out;
}

function extractCommandSegmentTokenSets(command: string): Array<Set<string>> {
  const trimmed = command.trim();
  if (!trimmed) return [];
  const execSegments = trimmed
    .split(/&&|\|\||;|\n/u)
    .map((part) => part.trim())
    .filter(
      (part) =>
        part.length > 0 &&
        !SHELL_SETUP_SEGMENT_RE.test(part) &&
        !isTrivialProbeCommand(part),
    );
  const targetSegments = execSegments.length > 0 ? execSegments : [trimmed];
  return targetSegments
    .map((seg) => extractSingleSegmentSignatureTokens(seg))
    .filter((tokens) => tokens.size > 0);
}

export function extractCommandSignatureTokens(command: string): Set<string> {
  const out = new Set<string>();
  for (const segTokens of extractCommandSegmentTokenSets(command)) {
    for (const tok of segTokens) out.add(tok);
  }
  return out;
}

/**
 * Require a succeeding PostToolUse command to be non-trivial and cover every executable
 * segment of the failed command before crediting automatic error resolution.
 */
export function isRelatedToolRecovery(
  failedCommand: string,
  succeededCommand: string,
): boolean {
  const succ = succeededCommand.trim();
  if (succ && isTrivialProbeCommand(succ)) return false;
  const fail = failedCommand.trim();
  if (!fail || !succ) return true;
  const failSegments = extractCommandSegmentTokenSets(fail);
  const succTokens = extractCommandSignatureTokens(succ);
  if (failSegments.length === 0 || succTokens.size === 0) {
    const failPrefix = fail.split(/\s+/u).slice(0, 2).join(" ").toLowerCase();
    const succPrefix = succ.split(/\s+/u).slice(0, 2).join(" ").toLowerCase();
    return Boolean(failPrefix && succPrefix && failPrefix === succPrefix);
  }
  return failSegments.every((segTokens) => {
    for (const tok of segTokens) {
      if (succTokens.has(tok)) return true;
    }
    return false;
  });
}

export interface ActivePostToolInjection {
  cwd: string;
  lookupId: string;
  items: Array<{ id: string; revision: string }>;
  toolName: string;
  symptomKey: string;
  failedCommand: string;
  injectedAt: number;
  repeatFailures: number;
  attributed: boolean;
}

export interface ActiveTurnInjection {
  cwd: string;
  surface: "UserPromptSubmit" | "PostToolUse";
  items: Array<{ id: string; revision: string; lookupId: string }>;
  failedCommand?: string;
  injectedAt: number;
  attributed: boolean;
}

export interface TurnActionsReader {
  readLatestTurnActions(input: {
    threadId: string;
    provider?: "codex" | "agy" | "claude";
  }): Promise<ConversationTurnActions | null>;
}

export interface TurnAttributionEvaluation {
  result: "succeeded" | "failed";
  action: string;
  outcome: string;
  reason: string;
}

/**
 * Evaluate provider-verified ConversationTurnActions at Stop to produce
 * evidence-grounded auto-trajectory feedback without trusting raw stdout text.
 */
export function evaluateTurnActionsForAttribution(
  actions: ConversationTurnActions | null | undefined,
  surface: "UserPromptSubmit" | "PostToolUse",
  failedCommand?: string,
): TurnAttributionEvaluation | null {
  if (!actions) return null;
  const knownCommands = (actions.commands ?? []).filter(
    (cmd): cmd is { command: string; exitCode: number; failedExcerpt?: string } =>
      typeof cmd.exitCode === "number" && Number.isFinite(cmd.exitCode),
  );
  if (knownCommands.length === 0) return null;

  const substantive = knownCommands.filter(
    (cmd) => !isTrivialProbeCommand(cmd.command),
  );
  const editedCount = actions.editedFiles?.length ?? 0;

  if (surface === "PostToolUse") {
    const base = substantive.length > 0 ? substantive : knownCommands;
    const trimmedFailed = failedCommand?.trim() ?? "";
    // When a failed command is known, only count related recovery/retry commands
    // so an unrelated succeeding command later in the turn cannot fabricate recovery.
    const effective = trimmedFailed
      ? base.filter((cmd) => isRelatedToolRecovery(trimmedFailed, cmd.command))
      : base;
    if (effective.length === 0) return null;
    const last = effective[effective.length - 1]!;
    const failedCount = effective.filter((cmd) => cmd.exitCode !== 0).length;
    if (last.exitCode === 0) {
      return {
        result: "succeeded",
        action: "TurnCompleted:commands_passed",
        outcome: "error_resolved_in_turn",
        reason: `主动注入经验后本轮命令恢复通过（${effective.length} 条命令，末条 exit 0）`,
      };
    }
    if (failedCount >= 2) {
      return {
        result: "failed",
        action: "TurnCompleted:commands_failed",
        outcome: "error_persisted_in_turn",
        reason: `主动注入经验后本轮仍以命令失败结束（${failedCount}/${effective.length} 条失败，末条 exit ${last.exitCode}）`,
      };
    }
    return null;
  }

  // UserPromptSubmit: require at least one substantive (non-probe) command execution
  // so read-only exploration or pure Q&A turns never generate noisy feedback.
  if (substantive.length === 0) return null;
  const last = substantive[substantive.length - 1]!;
  const passedCount = substantive.filter((cmd) => cmd.exitCode === 0).length;
  const failedCount = substantive.length - passedCount;
  if (last.exitCode === 0 && passedCount > 0) {
    const editSuffix = editedCount > 0 ? `，修改 ${editedCount} 个文件` : "";
    return {
      result: "succeeded",
      action: "TurnCompleted:commands_passed",
      outcome: "turn_completed_with_verified_commands",
      reason: `主动注入经验后本轮实质命令执行通过（${passedCount}/${substantive.length} 条 exit 0${editSuffix}）`,
    };
  }
  if (last.exitCode !== 0 && failedCount >= 2) {
    return {
      result: "failed",
      action: "TurnCompleted:commands_failed",
      outcome: "turn_ended_with_repeated_command_failures",
      reason: `主动注入经验后本轮实质命令连续失败结束（${failedCount}/${substantive.length} 条失败，末条 exit ${last.exitCode}）`,
    };
  }
  return null;
}

export async function runTurnCompletionAttribution(input: {
  threadId: string;
  provider: "codex" | "agy" | "claude";
  pending: ActiveTurnInjection[];
  turnActionsReader: TurnActionsReader;
  recordFeedback: (
    cwd: string,
    payload: AutoTrajectoryFeedbackInput,
  ) => Promise<unknown>;
}): Promise<void> {
  let actions: ConversationTurnActions | null;
  try {
    actions = await input.turnActionsReader.readLatestTurnActions({
      threadId: input.threadId,
      provider: input.provider,
    });
  } catch {
    return;
  }
  if (!actions) return;
  const writes: Array<Promise<unknown>> = [];
  for (const entry of input.pending) {
    const evaluation = evaluateTurnActionsForAttribution(
      actions,
      entry.surface,
      entry.failedCommand,
    );
    if (!evaluation) continue;
    for (const item of entry.items) {
      writes.push(
        input.recordFeedback(entry.cwd, {
          lookupId: item.lookupId,
          id: item.id,
          revision: item.revision,
          ...evaluation,
        }),
      );
    }
  }
  await Promise.allSettled(writes);
}

export function normalizeSymptomKey(toolName: string, symptom: string): string {
  const normalizedTool = toolName.trim().toLowerCase() || "tool";
  const normalizedText = symptom
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[0-9a-f]{7,40}/g, "<hex>")
    .trim()
    .slice(0, 120);
  return `${normalizedTool}::${normalizedText}`;
}

export function isCompatibleToolResolution(
  injectedTool: string,
  currentTool: string,
): boolean {
  const a = injectedTool.trim().toLowerCase();
  const b = currentTool.trim().toLowerCase();
  if (!a || !b || a === b) return true;
  const shellTools = new Set(["bash", "run_command", "exec_command", "shell", "terminal"]);
  return shellTools.has(a) && shellTools.has(b);
}

export interface AutoTrajectoryFeedbackInput {
  lookupId: string;
  id: string;
  revision: string;
  result: "succeeded" | "failed";
  reason: string;
  action: string;
  outcome: string;
}

interface StoredLookup {
  repositoryId: string;
  namespace: string;
  matches: Array<{ id: string; revision: string }>;
}

/**
 * Persist deduplicated automatic trajectory-attributed feedback when a previously
 * injected experience resolves (or repeatedly fails to resolve) a PostToolUse error.
 */
export function persistAutoTrajectoryFeedback(
  scope: { repositoryId: string; namespace: string; directory: string },
  input: AutoTrajectoryFeedbackInput,
): ExperienceFeedback | null {
  return withExperienceStore(scope.directory, (store) => {
    const lookup = store.get<StoredLookup>("lookups", input.lookupId);
    if (
      !lookup ||
      lookup.repositoryId !== scope.repositoryId ||
      lookup.namespace !== scope.namespace ||
      !lookup.matches.some(
        (item) => item.id === input.id && item.revision === input.revision,
      )
    ) {
      return null;
    }

    const existing = store.list<ExperienceFeedback>("feedback");
    if (
      existing.some(
        (fb) =>
          fb.lookupId === input.lookupId &&
          fb.id === input.id &&
          fb.revision === input.revision,
      )
    ) {
      return null;
    }

    const now = new Date().toISOString();
    const feedback: ExperienceFeedback = {
      feedbackId: randomUUID(),
      lookupId: input.lookupId,
      id: input.id,
      revision: input.revision,
      task: "proactive_hook_trajectory",
      decision: "used",
      reason: input.reason,
      action: input.action,
      outcome: input.outcome,
      result: input.result,
      repositoryId: scope.repositoryId,
      namespace: scope.namespace,
      recordedAt: now,
      attribution: "auto_trajectory",
      evidence: [],
    };

    store.transaction(() => {
      store.put("feedback", feedback.feedbackId, feedback);
      const record = store.get<ExperienceRecord>("records", input.id);
      if (
        !record ||
        record.revision !== input.revision ||
        record.state !== "active"
      ) {
        return;
      }
      if (input.result === "succeeded") {
        // Auto-trajectory success is a weak observational signal only:
        // do NOT overwrite verifiedAt or extend expiresAt, otherwise false-positive
        // injections hijack hot-index recency ordering and gain perpetual TTL extension.
        return;
      }

      // Require >= 2 distinct auto-attributed failures on the same revision before
      // triggering needs_revalidation, avoiding noisy single-run false invalidations.
      const priorFailures = existing.filter(
        (fb) =>
          fb.id === input.id &&
          fb.revision === input.revision &&
          fb.attribution === "auto_trajectory" &&
          fb.result === "failed",
      ).length;
      if (priorFailures + 1 >= AUTO_FAILURE_INVALIDATION_THRESHOLD) {
        const invalidated: ExperienceRecord = {
          ...record,
          state: "needs_revalidation",
          previousRevision: record.revision,
          revalidationReason: `auto_trajectory_failed:${input.reason.slice(0, 180)}`,
          revision: randomUUID(),
          updatedAt: now,
        };
        store.put("revisions", invalidated.revision, invalidated);
        store.put("records", invalidated.id, invalidated);
        store.upsertFtsRow(recordToFtsRow(invalidated));
      }
    });

    return feedback;
  });
}
