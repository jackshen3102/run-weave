import { checkpointAgyResume } from "../../../scheduled-tasks/providers/agy-resume";
import type {
  CliProbeContext,
  HeadlessCapabilities,
  HeadlessExecutionFacet,
  HeadlessRawExecutionResult,
  HeadlessResumeCheckpoint,
  HeadlessResumeContext,
  NormalizedHeadlessEvent,
} from "../../types";
import { agyCliRuntimeFacet } from "./cli-runtime";

const MAX_AGY_ARGV_PROMPT_BYTES = 180_000;

const AGY_HEADLESS_CAPABILITIES: HeadlessCapabilities = {
  supportsNativeSchema: true,
  supportsPromptSchema: true,
  supportsEffort: true,
  supportsMcp: false,
  supportsImages: false,
  supportsResume: true,
  supportsStreaming: true,
  supportedSandboxPolicies: [
    "read_only",
    "workspace_write",
    "auto_review",
    "full_access",
  ],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function unwrapAgyEnvelope(value: Record<string, unknown>): unknown {
  if ("structured_output" in value && value.structured_output !== undefined) {
    const structured = value.structured_output;
    if (typeof structured === "string") return JSON.parse(structured) as unknown;
    if (structured !== null) return structured;
  }
  if ("result" in value) {
    const result = value.result;
    if (typeof result === "string") return JSON.parse(result) as unknown;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      return unwrapAgyEnvelope(result as Record<string, unknown>);
    }
  }
  if (typeof value.response === "string" && value.response.trim()) {
    return JSON.parse(value.response.trim()) as unknown;
  }
  return value;
}

export function parseAgyStdoutJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("provider_output_invalid_json");
  const parsed = JSON.parse(trimmed) as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return unwrapAgyEnvelope(parsed as Record<string, unknown>);
  }
  return parsed;
}

export function extractAgyStreamEvent(event: Record<string, unknown>): {
  conversationId: string;
  resultPayload?: unknown;
  text?: string;
  textDelta?: string;
} {
  const result = asRecord(event.result);
  const stepUpdate = asRecord(event.step_update);
  let conversationId = "";
  for (const candidate of [
    event.conversationId,
    event.conversation_id,
    event.session_id,
    result?.conversation_id,
    result?.conversationId,
    stepUpdate?.conversation_id,
    stepUpdate?.conversationId,
  ]) {
    if (typeof candidate === "string" && candidate.trim()) {
      conversationId = candidate.trim();
      break;
    }
  }
  if (typeof event.result === "string") {
    try {
      return {
        conversationId,
        resultPayload: JSON.parse(event.result) as unknown,
        text: event.result,
      };
    } catch {
      return { conversationId, text: event.result };
    }
  }
  if (result) {
    if (result.structured_output && typeof result.structured_output === "object") {
      return {
        conversationId,
        resultPayload: result.structured_output,
        ...(typeof result.response === "string"
          ? { text: result.response }
          : {}),
      };
    }
    if (typeof result.structured_output === "string") {
      try {
        return {
          conversationId,
          resultPayload: JSON.parse(result.structured_output) as unknown,
          text: result.structured_output,
        };
      } catch {
        return { conversationId, text: result.structured_output };
      }
    }
    if (typeof result.response === "string" && result.response.trim()) {
      try {
        return {
          conversationId,
          resultPayload: JSON.parse(result.response.trim()) as unknown,
          text: result.response,
        };
      } catch {
        return { conversationId, text: result.response };
      }
    }
    if ("outcome" in result) {
      return { conversationId, resultPayload: result };
    }
    return { conversationId };
  }
  if (
    stepUpdate?.step_type === "agent_response" &&
    typeof stepUpdate.text_delta === "string"
  ) {
    return { conversationId, textDelta: stepUpdate.text_delta };
  }
  if (typeof event.content === "string" && event.content.trim()) {
    return { conversationId, text: event.content };
  }
  return { conversationId };
}

export function parseAgyStreamLine(
  line: string,
): NormalizedHeadlessEvent | NormalizedHeadlessEvent[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const event = asRecord(parsed);
  if (!event) return null;

  const extracted = extractAgyStreamEvent(event);
  const emitted: NormalizedHeadlessEvent[] = [];
  if (extracted.conversationId) {
    emitted.push({ kind: "thread_started", threadId: extracted.conversationId });
  }

  const stepUpdate = asRecord(event.step_update);
  if (stepUpdate) {
    const stepType =
      typeof stepUpdate.step_type === "string" ? stepUpdate.step_type : "";
    const toolName =
      typeof stepUpdate.tool_name === "string"
        ? stepUpdate.tool_name
        : typeof stepUpdate.name === "string"
          ? stepUpdate.name
          : "";
    if (toolName === "submit_output" || stepType === "structured_output") {
      emitted.push({
        kind: "structured_submit",
        payload: stepUpdate.output ?? stepUpdate.payload,
      });
    } else if (
      stepType === "agent_response" &&
      typeof stepUpdate.text_delta === "string"
    ) {
      emitted.push({
        kind: "message",
        text: stepUpdate.text_delta,
        final: false,
      });
    } else if (stepType === "thinking" || stepType === "reasoning") {
      emitted.push({ kind: "reasoning" });
    } else if (toolName) {
      emitted.push({ kind: "tool_call", toolName });
    }
  } else if (extracted.resultPayload !== undefined) {
    emitted.push({
      kind: "structured_submit",
      payload: extracted.resultPayload,
    });
  } else if (extracted.text !== undefined) {
    emitted.push({ kind: "message", text: extracted.text, final: true });
  }

  if (emitted.length === 0) return null;
  return emitted.length === 1 ? emitted[0]! : emitted;
}

export const agyHeadlessFacet: HeadlessExecutionFacet = {
  capabilities: AGY_HEADLESS_CAPABILITIES,

  async probeCapabilities(ctx: CliProbeContext) {
    const spec = await agyCliRuntimeFacet.resolveLaunchSpec(ctx.env, {
      mode: "probe",
    });
    const version = await ctx.probeRunner.run(spec.binary, ["--version"], spec.env, {
      timeoutMs: 10_000,
    });
    if (version.reason) {
      return { available: false, reason: version.reason };
    }
    const help = await ctx.probeRunner.run(spec.binary, ["--help"], spec.env, {
      timeoutMs: 10_000,
      maxOutputBytes: 256 * 1024,
      captureStderr: true,
    });
    const helpOutput = `${help.stdout}\n${help.stderr}`;
    if (
      help.reason ||
      !helpOutput.includes("--json-schema") ||
      !helpOutput.includes("--output-format")
    ) {
      return { available: false, reason: "structured_result_unsupported" };
    }
    const policies: HeadlessCapabilities["supportedSandboxPolicies"] = [
      "read_only",
      ...(helpOutput.includes("--sandbox") ? (["workspace_write"] as const) : []),
      ...(helpOutput.includes("--mode") ? (["auto_review"] as const) : []),
      ...(helpOutput.includes("--dangerously-skip-permissions")
        ? (["full_access"] as const)
        : []),
    ];
    return {
      available: true,
      capabilities: {
        ...AGY_HEADLESS_CAPABILITIES,
        supportsResume: helpOutput.includes("--resume"),
        supportedSandboxPolicies: policies.length ? policies : ["read_only", "workspace_write"],
      },
    };
  },

  buildInvocation(req, spec) {
    if (Buffer.byteLength(req.prompt, "utf8") > MAX_AGY_ARGV_PROMPT_BYTES) {
      throw new Error("provider_prompt_too_large");
    }
    const stream = Boolean(req.callbacks?.onOutput || req.callbacks?.onThread || req.resumeThreadId);
    const policyArgs =
      req.sandboxPolicy === "full_access"
        ? ["--dangerously-skip-permissions"]
        : req.sandboxPolicy === "auto_review"
          ? ["--mode", "auto"]
          : ["--sandbox"];
    const args: string[] = [
      "-p",
      req.prompt,
      ...policyArgs,
      "--output-format",
      stream ? "stream-json" : "json",
      ...(req.outputSchema?.mode === "native" && req.outputSchema.schemaPath
        ? ["--json-schema", req.outputSchema.schemaPath]
        : []),
      ...(req.model ? ["--model", req.model] : []),
      ...(req.effort ? ["--effort", req.effort] : []),
      ...(req.resumeThreadId ? ["--resume", req.resumeThreadId] : []),
    ];
    return {
      command: spec.binary,
      args,
      env: spec.env,
      cwd: req.workingDirectory,
      streamMode: stream ? "jsonl" : "json",
    };
  },

  parseStreamLine: parseAgyStreamLine,

  async extractFinalOutput(raw: HeadlessRawExecutionResult): Promise<unknown> {
    for (let index = raw.events.length - 1; index >= 0; index -= 1) {
      const event = raw.events[index];
      if (event?.kind === "structured_submit" && event.payload !== undefined) {
        return event.payload;
      }
    }
    let lastFinalText = "";
    let streamedText = "";
    for (const event of raw.events) {
      if (event.kind === "message") {
        if (event.final) {
          lastFinalText = event.text;
        } else {
          streamedText += event.text;
        }
      }
    }
    const assembledText = (lastFinalText || streamedText).trim();
    if (assembledText) {
      try {
        return parseAgyStdoutJson(assembledText);
      } catch {
        return assembledText;
      }
    }
    return parseAgyStdoutJson(raw.stdout);
  },

  async checkpointResume(
    threadId: string,
    ctx: HeadlessResumeContext,
  ): Promise<HeadlessResumeCheckpoint> {
    if (!ctx.workingDirectory) {
      return { resumable: false, threadId, reason: "working_directory_missing" };
    }
    try {
      const checkpoint = await checkpointAgyResume(threadId, ctx.workingDirectory);
      return { resumable: true, threadId: checkpoint.targetId };
    } catch (error) {
      return {
        resumable: false,
        threadId,
        reason: error instanceof Error ? error.message : "thread_unavailable",
      };
    }
  },
};
