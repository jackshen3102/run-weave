import path from "node:path";
import { checkpointCodexResume } from "../../../scheduled-tasks/providers/codex-resume";
import { readProviderOutput } from "../../headless/types";
import type {
  CliLaunchSpec,
  CliProbeContext,
  HeadlessCapabilities,
  HeadlessExecutionFacet,
  HeadlessInvocationPlan,
  HeadlessRawExecutionResult,
  HeadlessResumeCheckpoint,
  HeadlessResumeContext,
  HeadlessRunRequest,
  NormalizedHeadlessEvent,
} from "../../types";
import { codexCliRuntimeFacet } from "./cli-runtime";

const CODEX_HEADLESS_CAPABILITIES: HeadlessCapabilities = {
  supportsNativeSchema: true,
  supportsPromptSchema: true,
  supportsEffort: true,
  supportsMcp: true,
  supportsImages: true,
  supportsResume: true,
  supportsStreaming: true,
  supportedSandboxPolicies: [
    "read_only",
    "workspace_write",
    "auto_review",
    "full_access",
  ],
};

export function buildCodexFamilyMcpArgs(
  mcp: HeadlessRunRequest["mcp"],
): string[] {
  if (!mcp) return [];
  const endpoint = new URL(mcp.url);
  if (
    endpoint.protocol !== "http:" ||
    !isLoopbackHostname(endpoint.hostname) ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error("provider_mcp_endpoint_invalid");
  }
  const serverName = mcp.serverName ?? "runweave-evolution";
  return [
    "--config",
    `mcp_servers.${serverName}.url=${JSON.stringify(endpoint.toString())}`,
    "--config",
    `mcp_servers.${serverName}.bearer_token_env_var="RUNWEAVE_EVOLUTION_MCP_TOKEN"`,
  ];
}

export function buildCodexFamilyInvocation(params: {
  request: HeadlessRunRequest;
  spec: CliLaunchSpec;
  workDir: string;
  allowEffort: boolean;
  includeLastMessageFile: boolean;
}): HeadlessInvocationPlan {
  const { request, spec, workDir, allowEffort, includeLastMessageFile } = params;
  const isReadOnly = request.sandboxPolicy === "read_only";
  const outputFile = includeLastMessageFile
    ? path.join(workDir, "last-message.json")
    : undefined;

  const prefixArgs: string[] = [
    ...spec.baseArgs,
    ...buildCodexFamilyMcpArgs(request.mcp),
    ...(isReadOnly && !request.images?.length && request.isolation?.disableFeatures?.length
      ? request.isolation.disableFeatures.flatMap((feature) => [
          "--disable",
          feature,
        ])
      : []),
    ...(isReadOnly && !request.images?.length
      ? ["--ask-for-approval", "never"]
      : []),
  ];

  const execArgs: string[] = ["exec"];
  if (request.isolation?.ignoreUserConfig) execArgs.push("--ignore-user-config");
  if (request.isolation?.ephemeral) execArgs.push("--ephemeral");
  if (request.isolation?.ignoreRules) execArgs.push("--ignore-rules");

  if (request.sandboxPolicy === "read_only") {
    execArgs.push("--sandbox", "read-only");
    if (request.images?.length) {
      execArgs.push(
        "-c",
        'web_search="disabled"',
        "-c",
        'approval_policy="never"',
      );
      if (request.isolation?.disableFeatures?.length) {
        execArgs.push(
          ...request.isolation.disableFeatures.flatMap((feature) => [
            "--disable",
            feature,
          ]),
        );
      }
    }
  } else if (request.sandboxPolicy === "auto_review") {
    execArgs.push(
      "--dangerously-bypass-hook-trust",
      "--approve-for-me",
      "--config",
      "sandbox_workspace_write.network_access=false",
    );
  } else if (request.sandboxPolicy === "full_access") {
    execArgs.push(
      "--dangerously-bypass-hook-trust",
      "--sandbox",
      "danger-full-access",
      "--config",
      'approval_policy="never"',
    );
  } else {
    execArgs.push(
      "--dangerously-bypass-hook-trust",
      "--sandbox",
      "workspace-write",
      "--config",
      'approval_policy="never"',
      "--config",
      "sandbox_workspace_write.network_access=false",
    );
  }

  execArgs.push("--skip-git-repo-check");
  if (!request.images?.length) {
    execArgs.push("--color", "never");
  }
  execArgs.push("--json", "--cd", request.workingDirectory);

  if (
    request.outputSchema?.mode === "native" &&
    request.outputSchema.schemaPath
  ) {
    execArgs.push("--output-schema", request.outputSchema.schemaPath);
  }
  if (request.model) {
    execArgs.push("--model", request.model);
  }
  if (allowEffort && request.effort) {
    execArgs.push(
      request.images?.length ? "-c" : "--config",
      `model_reasoning_effort=${JSON.stringify(request.effort)}`,
    );
  }
  if (request.images?.length) {
    execArgs.push(...request.images.flatMap((image) => ["--image", image]));
  }
  if (outputFile) {
    execArgs.push("--output-last-message", outputFile);
  }
  if (request.resumeThreadId) {
    execArgs.push("resume", request.resumeThreadId);
  }
  execArgs.push("-");

  return {
    command: spec.binary,
    args: [...prefixArgs, ...execArgs],
    env: spec.env,
    cwd: request.workingDirectory,
    stdinText: request.prompt,
    outputFile,
    streamMode: "jsonl",
  };
}

export function parseCodexStreamLine(line: string): NormalizedHeadlessEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const event = parsed as Record<string, unknown>;
  if (event.type === "thread.started" && typeof event.thread_id === "string") {
    return { kind: "thread_started", threadId: event.thread_id };
  }
  if (event.type === "turn.completed" && event.usage && typeof event.usage === "object") {
    const usage = event.usage as Record<string, unknown>;
    const inputTokens =
      typeof usage.input_tokens === "number" && Number.isSafeInteger(usage.input_tokens)
        ? usage.input_tokens
        : undefined;
    const cachedInputTokens =
      typeof usage.cached_input_tokens === "number" &&
      Number.isSafeInteger(usage.cached_input_tokens)
        ? usage.cached_input_tokens
        : undefined;
    const outputTokens =
      typeof usage.output_tokens === "number" &&
      Number.isSafeInteger(usage.output_tokens)
        ? usage.output_tokens
        : undefined;
    return { kind: "usage", inputTokens, cachedInputTokens, outputTokens };
  }
  if (event.type === "item.completed" && event.item && typeof event.item === "object") {
    const item = event.item as Record<string, unknown>;
    const itemType = typeof item.type === "string" ? item.type : "";
    if (itemType === "agent_message" && typeof item.text === "string") {
      return { kind: "message", text: item.text, final: true };
    }
    if (itemType === "reasoning") {
      return {
        kind: "reasoning",
        text: typeof item.text === "string" ? item.text : undefined,
      };
    }
    if (itemType === "error") {
      return {
        kind: "error",
        message: typeof item.message === "string" ? item.message : "provider_error",
      };
    }
    if (itemType) {
      return { kind: "tool_call", toolName: itemType };
    }
  }
  return null;
}

export async function extractCodexFinalOutput(
  raw: HeadlessRawExecutionResult,
  maxBytes = 16 * 1024 * 1024,
): Promise<unknown> {
  if (raw.outputFile) {
    return readProviderOutput(raw.outputFile, maxBytes);
  }
  for (let index = raw.events.length - 1; index >= 0; index -= 1) {
    const event = raw.events[index];
    if (event?.kind === "message" && event.text.trim()) {
      return event.text;
    }
  }
  return raw.stdout.trim();
}

export const codexHeadlessFacet: HeadlessExecutionFacet = {
  capabilities: CODEX_HEADLESS_CAPABILITIES,

  async probeCapabilities(ctx: CliProbeContext) {
    const spec = await codexCliRuntimeFacet.resolveLaunchSpec(ctx.env, {
      mode: "probe",
    });
    const version = await ctx.probeRunner.run(spec.binary, ["--version"], spec.env, {
      timeoutMs: 10_000,
    });
    if (version.reason) {
      return { available: false, reason: version.reason };
    }
    const auth = await ctx.probeRunner.run(spec.binary, ["login", "status"], spec.env, {
      timeoutMs: 10_000,
    });
    if (auth.reason) {
      return { available: false, reason: "authentication_required" };
    }
    const help = await ctx.probeRunner.run(spec.binary, ["exec", "--help"], spec.env, {
      timeoutMs: 10_000,
      maxOutputBytes: 256 * 1024,
    });
    if (help.reason || !help.stdout.includes("--output-schema")) {
      return { available: false, reason: "structured_result_unsupported" };
    }
    const supportedSandboxPolicies: HeadlessCapabilities["supportedSandboxPolicies"] =
      [
        "read_only",
        "workspace_write",
        ...(help.stdout.includes("--approve-for-me")
          ? (["auto_review"] as const)
          : []),
        ...(help.stdout.includes("danger-full-access")
          ? (["full_access"] as const)
          : []),
      ];
    let supportsResume = false;
    const resumeHelp = await ctx.probeRunner.run(
      spec.binary,
      ["exec", "resume", "--help"],
      spec.env,
      { timeoutMs: 10_000, maxOutputBytes: 256 * 1024 },
    );
    if (
      !resumeHelp.reason &&
      resumeHelp.stdout.includes("--output-schema") &&
      resumeHelp.stdout.includes("--json")
    ) {
      supportsResume = true;
    }
    return {
      available: true,
      capabilities: {
        ...CODEX_HEADLESS_CAPABILITIES,
        supportsImages: help.stdout.includes("--image"),
        supportsResume,
        supportedSandboxPolicies,
      },
    };
  },

  buildInvocation(req, spec, workDir) {
    return buildCodexFamilyInvocation({
      request: req,
      spec,
      workDir,
      allowEffort: true,
      includeLastMessageFile:
        req.sandboxPolicy === "read_only" && !req.callbacks?.onOutput,
    });
  },

  parseStreamLine: parseCodexStreamLine,

  extractFinalOutput(raw) {
    return extractCodexFinalOutput(raw, raw.maxOutputBytes);
  },

  async checkpointResume(
    threadId: string,
    ctx: HeadlessResumeContext,
  ): Promise<HeadlessResumeCheckpoint> {
    if (!ctx.workingDirectory) {
      return { resumable: false, threadId, reason: "working_directory_missing" };
    }
    try {
      await checkpointCodexResume(threadId, ctx.workingDirectory);
      return { resumable: true, threadId };
    } catch (error) {
      return {
        resumable: false,
        threadId,
        reason: error instanceof Error ? error.message : "thread_unavailable",
      };
    }
  },
};

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    hostname === "localhost"
  );
}
