import {
  toLegacyTraeProviderId,
  type AgentProviderId,
} from "@runweave/shared/agent-providers";
import type {
  ScheduledExecutionPolicy,
  ScheduledTaskProvider,
} from "@runweave/shared/scheduled-tasks";
import {
  createDefaultAgentProviderRegistry,
  HeadlessExecutionService,
  type AgentProviderRegistry,
  type HeadlessSandboxPolicy,
} from "../../agent-providers";
import { verifyScheduledHeadlessResult } from "../../task-contract";
import { ScheduledTaskError } from "../errors";
import {
  parseScheduledResult,
  scheduledPrompt,
  scheduledResultSchema,
} from "./result";
import type {
  ScheduledProviderAdapter,
  ScheduledProviderRequest,
  ScheduledProviderResult,
} from "./types";

const SCHEDULED_TASK_RUNTIME_ENV_KEYS = [
  "RUNWEAVE_SCHEDULED_TASK_RUN_ID",
  "RUNWEAVE_BROWSER_GROUP_ID",
  "RUNWEAVE_PROJECT_ID",
  "PLAYWRIGHT_MCP_CDP_ENDPOINT",
  "RUNWEAVE_CLI_BIN",
  "RUNWEAVE_SERVER_URL",
  "RUNWEAVE_API_BASE",
  "RUNWEAVE_CONFIG_FILE",
  "RUNWEAVE_PROFILE",
  "RUNWEAVE_DATA_DIR",
  "RUNWEAVE_HOME",
] as const;

function pickScheduledRuntimeEnv(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {};
  for (const key of SCHEDULED_TASK_RUNTIME_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) {
      picked[key] = value;
    }
  }
  return picked;
}

function mapExecutionPolicy(
  policy: ScheduledExecutionPolicy | undefined,
): HeadlessSandboxPolicy {
  if (policy === "full-access") return "full_access";
  if (policy === "auto-review") return "auto_review";
  return "workspace_write";
}

export function finalizeHeadlessScheduledResult(params: {
  provider: ScheduledTaskProvider;
  threadId: string;
  runId: string;
  prompt: string;
  rawText: string;
  rawEvents: unknown[];
}): ScheduledProviderResult {
  const parsed = parseScheduledResult(params.rawText);
  return verifyScheduledHeadlessResult({
    provider: params.provider,
    threadId: params.threadId,
    runId: params.runId,
    prompt: params.prompt,
    parsed,
    rawEvents: params.rawEvents,
  });
}

export class HeadlessScheduledTaskAdapter implements ScheduledProviderAdapter {
  readonly provider: ScheduledTaskProvider;
  private readonly canonicalProvider: AgentProviderId;

  constructor(
    provider: AgentProviderId,
    private readonly options: {
      binary?: string;
      autoReviewSupported?: boolean;
      fullAccessSupported?: boolean;
      requireTurnCompleted?: boolean;
      buildEnv: (
        source: NodeJS.ProcessEnv,
        runId: string,
        projectId: string | undefined,
      ) => NodeJS.ProcessEnv;
      registry?: AgentProviderRegistry;
    },
  ) {
    this.canonicalProvider = provider;
    this.provider = toLegacyTraeProviderId(provider) as ScheduledTaskProvider;
  }

  async run(
    request: ScheduledProviderRequest,
  ): Promise<ScheduledProviderResult> {
    if (request.signal.aborted) throw new Error("provider_cancelled");
    if (
      request.executionPolicy === "auto-review" &&
      !this.options.autoReviewSupported
    ) {
      throw new Error("execution_policy_unavailable");
    }
    if (
      request.executionPolicy === "full-access" &&
      !this.options.fullAccessSupported
    ) {
      throw new Error("execution_policy_unavailable");
    }

    const ownsRegistry = !this.options.registry;
    const registry =
      this.options.registry ?? createDefaultAgentProviderRegistry(process.env);
    try {
      const headless = new HeadlessExecutionService(registry);
      if (request.resumeThreadId) {
        const checkpoint = await headless.checkpointResume(
          this.canonicalProvider,
          request.resumeThreadId,
          { workingDirectory: request.workingDirectory },
        );
        if (!checkpoint.resumable) {
          throw new ScheduledTaskError(
            "thread_unavailable",
            409,
            checkpoint.reason || "The original thread history is unavailable",
          );
        }
      }

      const scheduledEnv = this.options.buildEnv(
        process.env,
        request.runId,
        request.projectId,
      );
      const res = await headless.run(
        {
          provider: this.canonicalProvider,
          prompt: scheduledPrompt(request.prompt, request.runId),
          workingDirectory: request.workingDirectory,
          sandboxPolicy: mapExecutionPolicy(request.executionPolicy),
          model: request.model,
          effort: request.effort,
          outputSchema: {
            jsonSchema: scheduledResultSchema as Record<string, unknown>,
            mode: "native",
          },
          resumeThreadId: request.resumeThreadId,
          extraEnv: pickScheduledRuntimeEnv(scheduledEnv),
          limits: {
            maxWallTimeMs: request.maxWallTimeMs,
            maxOutputBytes: request.maxOutputBytes,
          },
          signal: request.signal,
          callbacks: {
            onSpawn: request.onSpawn,
            onThread: request.onThread,
            onOutput: request.onOutput,
          },
        },
        {
          env: scheduledEnv,
          binaryOverride: this.options.binary,
        },
      );

      if (!res.threadId) {
        throw new Error("provider_thread_missing");
      }
      if (this.options.requireTurnCompleted) {
        const hasCompleted = res.rawEvents.some(
          (event) =>
            event &&
            typeof event === "object" &&
            (event as { type?: unknown }).type === "turn.completed",
        );
        if (!hasCompleted) {
          throw new Error("provider_completion_missing");
        }
      }
      const rawText =
        typeof res.output === "string" ? res.output : JSON.stringify(res.output);
      return finalizeHeadlessScheduledResult({
        provider: this.provider,
        threadId: res.threadId,
        runId: request.runId,
        prompt: request.prompt,
        rawText,
        rawEvents: res.rawEvents,
      });
    } finally {
      if (ownsRegistry) {
        await registry.dispose().catch(() => undefined);
      }
    }
  }
}
