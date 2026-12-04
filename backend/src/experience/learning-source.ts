import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import type { ActivityFactDto } from "@runweave/shared/activity";
import type { ActivityStore } from "../activity/recording/store";
import { redactExcerpt } from "./evidence";

const AGY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface PlannedToolCallMeta {
  toolName: string;
  normalizedArgs: string;
  keyValue: string;
}

interface AgyTranscriptStep {
  stepIndex: number;
  type: string;
  createdAtMs: number;
  content: string;
  plannedTool?: PlannedToolCallMeta;
}

interface AgyToolRequestMatchInfo {
  requestedAtMs?: number;
  toolName?: string;
  requestText?: string;
}

function unwrapEncodedArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    /^-?\d+(?:\.\d+)?$/u.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return value;
    }
  }
  return value;
}

function extractPrimaryArgHint(obj: Record<string, unknown>): string {
  for (const key of [
    "CommandLine",
    "command",
    "cmd",
    "Path",
    "path",
    "file_path",
    "TargetFile",
    "Query",
    "query",
    "Url",
    "url",
    "TaskId",
  ]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim().replace(/\s+/gu, " ");
    }
  }
  return "";
}

function normalizeToolArgsForMatch(raw: unknown): {
  normalizedArgs: string;
  keyValue: string;
} {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON raw text.
      }
    }
    if (!obj) {
      const compact = trimmed.replace(/\s+/gu, " ");
      return { normalizedArgs: compact, keyValue: compact };
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return { normalizedArgs: "", keyValue: "" };
  const unwrapped: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    unwrapped[key] = unwrapEncodedArgValue(obj[key]);
  }
  return {
    normalizedArgs: JSON.stringify(unwrapped).replace(/\s+/gu, " "),
    keyValue: extractPrimaryArgHint(unwrapped),
  };
}

function toolArgMatchScore(
  planned: PlannedToolCallMeta,
  reqToolName: string,
  reqNormalized: { normalizedArgs: string; keyValue: string },
): number {
  if (
    reqToolName &&
    planned.toolName &&
    planned.toolName.toLowerCase() !== reqToolName.toLowerCase()
  ) {
    return -1;
  }
  if (
    planned.normalizedArgs &&
    reqNormalized.normalizedArgs &&
    planned.normalizedArgs === reqNormalized.normalizedArgs
  ) {
    return 100;
  }
  if (planned.keyValue && reqNormalized.keyValue) {
    if (planned.keyValue === reqNormalized.keyValue) return 90;
    const minLen = Math.min(planned.keyValue.length, reqNormalized.keyValue.length);
    if (
      minLen >= 12 &&
      (planned.keyValue.startsWith(reqNormalized.keyValue.slice(0, minLen)) ||
        reqNormalized.keyValue.startsWith(planned.keyValue.slice(0, minLen)))
    ) {
      return 75;
    }
    return -1;
  }
  if (
    planned.normalizedArgs.length >= 16 &&
    reqNormalized.normalizedArgs.length >= 16 &&
    (planned.normalizedArgs.startsWith(reqNormalized.normalizedArgs.slice(0, 48)) ||
      reqNormalized.normalizedArgs.startsWith(planned.normalizedArgs.slice(0, 48)))
  ) {
    return 60;
  }
  return reqToolName && planned.toolName.toLowerCase() === reqToolName.toLowerCase()
    ? 10
    : 0;
}

class AgyTranscriptToolRecovery {
  private loaded = false;
  private steps: AgyTranscriptStep[] = [];
  private readonly byStepIndex = new Map<number, AgyTranscriptStep>();
  private readonly consumedSteps = new Set<number>();

  constructor(private readonly threadId: string) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!AGY_UUID_PATTERN.test(this.threadId)) return;
    let brainDirectory: string;
    try {
      brainDirectory = resolveAgyConfiguration().brainDirectory;
    } catch {
      return;
    }
    const transcriptPath = path.join(
      brainDirectory,
      this.threadId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    let raw: string;
    try {
      raw = await readFile(transcriptPath, "utf8");
    } catch {
      return;
    }
    const plannedByStepIndex = new Map<number, PlannedToolCallMeta>();
    for (const line of raw.split(/\r?\n/u)) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const obj = parsed as Record<string, unknown>;
      const stepIndex = obj.step_index;
      if (typeof stepIndex !== "number" || !Number.isSafeInteger(stepIndex)) {
        continue;
      }
      const type = typeof obj.type === "string" ? obj.type : "";
      if (type === "PLANNER_RESPONSE" && Array.isArray(obj.tool_calls)) {
        for (let idx = 0; idx < obj.tool_calls.length; idx += 1) {
          const tc = obj.tool_calls[idx];
          if (!tc || typeof tc !== "object") continue;
          const tcObj = tc as Record<string, unknown>;
          const toolName =
            typeof tcObj.name === "string" ? tcObj.name.trim() : "";
          const norm = normalizeToolArgsForMatch(tcObj.args);
          plannedByStepIndex.set(stepIndex + 1 + idx, {
            toolName,
            normalizedArgs: norm.normalizedArgs,
            keyValue: norm.keyValue,
          });
        }
      }
      const createdAtMs =
        typeof obj.created_at === "string" ? Date.parse(obj.created_at) : NaN;
      const content = typeof obj.content === "string" ? obj.content : "";
      const step: AgyTranscriptStep = {
        stepIndex,
        type,
        createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0,
        content,
      };
      this.steps.push(step);
      this.byStepIndex.set(stepIndex, step);
    }
    for (const step of this.steps) {
      if (step.type === "GENERIC") {
        const meta = plannedByStepIndex.get(step.stepIndex);
        if (meta) step.plannedTool = meta;
      }
    }
  }

  async resolveCompletedToolText(
    fact: ActivityFactDto,
    reqInfo?: AgyToolRequestMatchInfo,
  ): Promise<string | null> {
    await this.ensureLoaded();
    if (this.steps.length === 0) return null;

    const rawStepIdx = fact.payload.stepIdx;
    if (typeof rawStepIdx === "number" && Number.isSafeInteger(rawStepIdx)) {
      const exact = this.byStepIndex.get(rawStepIdx);
      if (exact) {
        this.consumedSteps.add(exact.stepIndex);
        return exact.content;
      }
    }

    // Fallback when stepIdx is absent: match against the PLANNER_RESPONSE tool_calls
    // metadata bound to each GENERIC step first so concurrent same-second tool calls
    // never swap outputs across different requests.
    const anchorMs = reqInfo?.requestedAtMs ?? Date.parse(fact.occurredAt);
    if (!Number.isFinite(anchorMs)) return null;
    const reqToolName = (
      reqInfo?.toolName ??
      (typeof fact.payload.toolName === "string" ? fact.payload.toolName : "")
    ).trim();
    const reqNorm = reqInfo?.requestText
      ? normalizeToolArgsForMatch(reqInfo.requestText)
      : { normalizedArgs: "", keyValue: "" };

    let best: AgyTranscriptStep | null = null;
    let bestScore = -1;
    let bestDelta = Infinity;
    for (const step of this.steps) {
      if (step.type !== "GENERIC" || this.consumedSteps.has(step.stepIndex)) {
        continue;
      }
      if (!step.createdAtMs) continue;
      const delta = Math.abs(step.createdAtMs - anchorMs);
      if (delta > 60_000) continue;

      let score = 0;
      if (step.plannedTool) {
        score = toolArgMatchScore(step.plannedTool, reqToolName, reqNorm);
        if (score < 0) continue;
      }

      if (score > bestScore || (score === bestScore && delta < bestDelta)) {
        best = step;
        bestScore = score;
        bestDelta = delta;
      }
    }
    if (!best) return null;
    this.consumedSteps.add(best.stepIndex);
    return best.content;
  }
}

export interface LearningSource {
  terminalSessionId: string;
  threadId: string;
  panelId: string | null;
  completedAt: string;
  channel: "stable" | "beta" | "dev";
  /** Completion-time Activity snapshot; optional for jobs queued by older versions. */
  asOfActivityOffset?: number;
}
export interface LearningFact {
  id: string;
  kind: string;
  toolUseId: string | null;
  toolName: string | null;
  text: string;
  /** Position in the full redacted source; offsets use UTF-16 code units. */
  source?: { eventId: string; sha256: string; start: number; end: number };
  /** Text-only analysis cannot use omitted images to establish an outcome. */
  omittedImageContent?: boolean;
}

/** Use stored tool results, never a completion summary as proof of success. */
export async function readLearningFacts(
  store: ActivityStore | null,
  source: LearningSource,
): Promise<LearningFact[]> {
  if (!store) throw new Error("experience_activity_unavailable");
  const selected: ActivityFactDto[] = [];
  let cursor: string | undefined;
  let asOfActivityOffset = source.asOfActivityOffset;
  let foundBoundary = false;
  // A bounded scan also recovers older jobs without a completion-time snapshot.
  for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
    const page = await store.facts({
      threadId: source.threadId,
      terminalSessionId: source.terminalSessionId,
      runtimeChannel: source.channel,
      asOfActivityOffset,
      cursor,
      limit: 200,
    });
    asOfActivityOffset = page.asOfActivityOffset;
    let stopAfterAgyTurn = false;
    for (const fact of page.facts) {
      if (
        fact.occurredAt > source.completedAt ||
        fact.scope.runId ||
        (fact.scope.panelId ?? null) !== source.panelId
      )
        continue;
      const isAgyFact = fact.payload.agent === "agy";
      if (
        foundBoundary &&
        isAgyFact &&
        (fact.eventName === "agent.response.observed" ||
          fact.eventName === "agent.thread.started" ||
          fact.eventName === "agent.thread.resumed")
      ) {
        stopAfterAgyTurn = true;
        break;
      }
      selected.push(fact);
      if (fact.eventName === "user.query.submit_requested") {
        foundBoundary = true;
        if (!isAgyFact) break;
      }
    }
    if ((foundBoundary && !selected.some((f) => f.payload.agent === "agy")) || stopAfterAgyTurn || !page.nextCursor) break;
    cursor = page.nextCursor;
    if (pageIndex === 49) throw new Error("experience_source_scan_limit");
  }
  if (!foundBoundary) throw new Error("experience_turn_boundary_missing");
  selected.reverse();
  const output: LearningFact[] = [];
  let bytes = 0;
  let lastUserQueryText: string | null = null;
  const agyRecovery = new AgyTranscriptToolRecovery(source.threadId);
  const requestInfoByToolUseId = new Map<string, AgyToolRequestMatchInfo>();
  for (const fact of selected) {
    if (
      fact.eventName === "agent.tool.requested" &&
      typeof fact.payload.toolUseId === "string"
    ) {
      const ts = Date.parse(fact.occurredAt);
      requestInfoByToolUseId.set(fact.payload.toolUseId, {
        ...(Number.isFinite(ts) ? { requestedAtMs: ts } : {}),
        ...(typeof fact.payload.toolName === "string"
          ? { toolName: fact.payload.toolName }
          : {}),
      });
    }
  }
  for (const fact of selected) {
    if (
      ![
        "user.query.submit_requested",
        "agent.tool.requested",
        "agent.tool.completed",
        "agent.response.observed",
      ].includes(fact.eventName)
    )
      continue;
    let text: string;
    let omittedImageContent = false;
    if (
      fact.contentDescriptors.length === 0 &&
      fact.payload.agent === "agy" &&
      fact.eventName === "agent.tool.completed"
    ) {
      const toolUseId =
        typeof fact.payload.toolUseId === "string"
          ? fact.payload.toolUseId
          : undefined;
      const recovered = await agyRecovery.resolveCompletedToolText(
        fact,
        toolUseId ? requestInfoByToolUseId.get(toolUseId) : undefined,
      );
      if (recovered === null) {
        throw new Error("experience_source_unavailable");
      }
      const projected = projectToolImages(recovered);
      text = redactExcerpt(projected.text);
      omittedImageContent = projected.omittedImageContent;
      if (Buffer.byteLength(text) > 4 * 1024 * 1024) {
        throw new Error("experience_partial_source_budget_exceeded");
      }
    } else {
      const read = await readFactText(store, fact);
      text = read.text;
      omittedImageContent = read.omittedImageContent;
      if (
        fact.eventName === "agent.tool.requested" &&
        typeof fact.payload.toolUseId === "string"
      ) {
        const existingInfo = requestInfoByToolUseId.get(fact.payload.toolUseId);
        if (existingInfo) {
          existingInfo.requestText = text;
        }
      }
    }
    if (
      fact.eventName === "user.query.submit_requested" &&
      fact.payload.agent === "agy" &&
      lastUserQueryText === text
    ) {
      // Agy PreInvocation fires before every model step in a multi-tool turn with the same lastUserInput.
      continue;
    }
    if (fact.eventName === "user.query.submit_requested") {
      lastUserQueryText = text;
    }
    bytes += Buffer.byteLength(text);
    if (bytes > 4 * 1024 * 1024)
      throw new Error("experience_partial_source_budget_exceeded");
    output.push({
      id: fact.eventId,
      kind: fact.eventName,
      toolUseId:
        typeof fact.payload.toolUseId === "string"
          ? fact.payload.toolUseId
          : null,
      toolName:
        typeof fact.payload.toolName === "string"
          ? fact.payload.toolName
          : null,
      text,
      ...(omittedImageContent ? { omittedImageContent: true } : {}),
    });
  }
  return output;
}

async function readFactText(
  store: ActivityStore,
  fact: ActivityFactDto,
): Promise<{ text: string; omittedImageContent: boolean }> {
  if (fact.contentDescriptors.length === 0) {
    throw new Error("experience_source_unavailable");
  }
  const parts: string[] = [];
  let omittedImageContent = false;
  for (const descriptor of fact.contentDescriptors) {
    if (descriptor.availability !== "available")
      throw new Error("experience_source_expired");
    const value = await store.content(descriptor.contentId);
    if (typeof value?.bytesBase64 !== "string")
      throw new Error("experience_source_unavailable");
    const raw = Buffer.from(value.bytesBase64, "base64").toString("utf8");
    const projected =
      fact.eventName === "agent.tool.completed"
        ? projectToolImages(raw)
        : { text: raw, omittedImageContent: false };
    const text = projected.text;
    omittedImageContent ||= projected.omittedImageContent;
    if (Buffer.byteLength(text) > 4 * 1024 * 1024)
      throw new Error("experience_partial_source_budget_exceeded");
    parts.push(redactExcerpt(text));
  }
  return { text: parts.join("\n"), omittedImageContent };
}

/** Keep the original Activity content intact; only project known image blocks. */
function projectToolImages(text: string): {
  text: string;
  omittedImageContent: boolean;
} {
  let blocks: unknown;
  try {
    blocks = JSON.parse(text);
  } catch {
    return { text, omittedImageContent: false };
  }
  if (!Array.isArray(blocks)) return { text, omittedImageContent: false };
  let omittedImageContent = false;
  const projected = blocks.map((block: unknown) => {
    if (
      !block ||
      typeof block !== "object" ||
      !("type" in block) ||
      block.type !== "input_image" ||
      !("image_url" in block) ||
      typeof block.image_url !== "string" ||
      !block.image_url.startsWith("data:")
    )
      return block;
    omittedImageContent = true;
    return {
      type: "omitted_image",
      reason:
        "Image not inspected by text-only experience analysis; not outcome evidence",
      sourceBytes: Buffer.byteLength(block.image_url),
      sha256: createHash("sha256").update(block.image_url).digest("hex"),
    };
  });
  return {
    text: omittedImageContent ? JSON.stringify(projected) : text,
    omittedImageContent,
  };
}
