import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

const BACKFILL_PARAM_KEYS = [
  "CommandLine",
  "command",
  "cmd",
  "Path",
  "TargetFile",
  "path",
  "file_path",
] as const;

interface TranscriptToolCallEntry {
  plannerStepIndex: number;
  nameLower: string;
  args: Record<string, unknown>;
  consumedByStepIndex?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTruncatedKeys(paramsObj: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const key of BACKFILL_PARAM_KEYS) {
    const val = paramsObj[key];
    if (typeof val === "string" && val.endsWith("…")) {
      keys.push(key);
    }
  }
  return keys;
}

function extractConversationIdFromEvents(rawEvents: readonly unknown[]): string {
  for (const raw of rawEvents) {
    const ev = asRecord(raw);
    if (!ev) continue;
    const step = asRecord(ev.step_update);
    const result = asRecord(ev.result);
    for (const candidate of [
      ev.conversation_id,
      ev.conversationId,
      step?.conversation_id,
      step?.conversationId,
      result?.conversation_id,
      result?.conversationId,
    ]) {
      if (typeof candidate === "string" && UUID_PATTERN.test(candidate.trim())) {
        return candidate.trim();
      }
    }
  }
  return "";
}

function readVerifiedTranscriptToolCalls(
  conversationId: string,
  brainDirectory?: string,
): TranscriptToolCallEntry[] {
  if (!UUID_PATTERN.test(conversationId)) return [];
  let rootDir: string;
  try {
    rootDir = brainDirectory?.trim() || resolveAgyConfiguration().brainDirectory;
  } catch {
    return [];
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(rootDir);
  } catch {
    return [];
  }
  const transcriptPath = path.join(
    rootDir,
    conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  let text: string;
  try {
    const stat = lstatSync(transcriptPath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_TRANSCRIPT_BYTES
    ) {
      return [];
    }
    const resolved = realpathSync(transcriptPath);
    if (!resolved.startsWith(`${rootReal}${path.sep}`)) return [];
    text = readFileSync(resolved, "utf8");
  } catch {
    return [];
  }

  const entries: TranscriptToolCallEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const row = asRecord(parsed);
    if (!row || !Array.isArray(row.tool_calls)) continue;
    const plannerStepIndex =
      typeof row.step_index === "number" ? row.step_index : -1;
    for (const rawCall of row.tool_calls) {
      const callRec = asRecord(rawCall);
      const argsRec = asRecord(callRec?.args);
      const name = typeof callRec?.name === "string" ? callRec.name.trim() : "";
      if (!argsRec || !name) continue;
      entries.push({
        plannerStepIndex,
        nameLower: name.toLowerCase(),
        args: argsRec,
      });
    }
  }
  return entries;
}

/**
 * AGY `--output-format stream-json` truncates `step_update.tool_info.parameters` string values
 * at 512 chars + `…`, while storing the full tool_calls in `transcript_full.jsonl`.
 * Backfills truncated tool parameters in-place when `transcript_full.jsonl` is available.
 */
export function backfillAgyRawEventsFromTranscriptSync(
  rawEvents: unknown[],
  options?: { threadId?: string | null; brainDirectory?: string },
): void {
  let hasTruncatedStep = false;
  for (const raw of rawEvents) {
    const step = asRecord(asRecord(raw)?.step_update);
    const paramsObj = asRecord(asRecord(step?.tool_info)?.parameters);
    if (paramsObj && extractTruncatedKeys(paramsObj).length > 0) {
      hasTruncatedStep = true;
      break;
    }
  }
  if (!hasTruncatedStep) return;

  const conversationId =
    (options?.threadId && UUID_PATTERN.test(options.threadId.trim())
      ? options.threadId.trim()
      : "") || extractConversationIdFromEvents(rawEvents);
  if (!conversationId) return;

  const entries = readVerifiedTranscriptToolCalls(
    conversationId,
    options?.brainDirectory,
  );
  if (entries.length === 0) return;

  for (const raw of rawEvents) {
    const step = asRecord(asRecord(raw)?.step_update);
    if (!step) continue;
    const toolInfo = asRecord(step.tool_info);
    const paramsObj = asRecord(toolInfo?.parameters);
    if (!paramsObj) continue;
    const truncatedKeys = extractTruncatedKeys(paramsObj);
    if (truncatedKeys.length === 0) continue;

    const stepIndex =
      typeof step.step_index === "number" ? step.step_index : undefined;
    const toolName = (
      typeof step.tool_name === "string" && step.tool_name.trim()
        ? step.tool_name
        : typeof toolInfo?.name === "string"
          ? toolInfo.name
          : ""
    )
      .trim()
      .toLowerCase();

    let matched =
      stepIndex !== undefined
        ? entries.find((entry) => entry.consumedByStepIndex === stepIndex)
        : undefined;

    if (!matched) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const cand = entries[i]!;
        if (cand.consumedByStepIndex !== undefined) continue;
        if (
          stepIndex !== undefined &&
          cand.plannerStepIndex >= 0 &&
          cand.plannerStepIndex >= stepIndex
        ) {
          continue;
        }
        if (toolName && cand.nameLower !== toolName) continue;
        const allMatch = truncatedKeys.every((key) => {
          const truncVal = String(paramsObj[key] ?? "");
          const prefix = truncVal.slice(0, -1).replace(/\uFFFD+$/g, "");
          const fullVal = cand.args[key];
          return typeof fullVal === "string" && fullVal.startsWith(prefix);
        });
        if (allMatch) {
          matched = cand;
          cand.consumedByStepIndex = stepIndex ?? -1;
          break;
        }
      }
    }

    if (matched) {
      for (const key of truncatedKeys) {
        const fullVal = matched.args[key];
        if (typeof fullVal === "string") {
          paramsObj[key] = fullVal;
        }
      }
    }
  }
}
