import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentProviderId } from "@runweave/shared/agent-providers";
import type { AgentProviderRegistry } from "../registry";
import { runHeadlessInvocation } from "./process-runner";
import type {
  HeadlessResumeCheckpoint,
  HeadlessResumeContext,
  HeadlessRunRequest,
  HeadlessRunResult,
  HeadlessUsage,
  NormalizedHeadlessEvent,
} from "./types";

export class HeadlessExecutionService {
  constructor(private readonly registry: AgentProviderRegistry) {}

  async run(
    request: HeadlessRunRequest,
    options?: { env?: NodeJS.ProcessEnv; binaryOverride?: string },
  ): Promise<HeadlessRunResult> {
    const provider = this.registry.get(request.provider);
    if (!provider?.headless) {
      throw new Error(`provider_headless_unsupported:${request.provider}`);
    }
    const facet = provider.headless;
    const caps = facet.capabilities;
    if (request.images?.length && !caps.supportsImages) {
      throw new Error(`provider_images_unsupported:${request.provider}`);
    }
    if (request.mcp && !caps.supportsMcp) {
      throw new Error(`provider_mcp_unsupported:${request.provider}`);
    }
    if (request.resumeThreadId && !caps.supportsResume) {
      throw new Error(`provider_resume_unsupported:${request.provider}`);
    }
    if (!caps.supportedSandboxPolicies.includes(request.sandboxPolicy)) {
      throw new Error(`provider_sandbox_unsupported:${request.provider}`);
    }

    const baseEnv = options?.env ?? this.registry.getEnv();
    const spec = await provider.cliRuntime.resolveLaunchSpec(baseEnv, {
      mode: "headless",
      mcpBearerToken: request.mcp?.bearerToken,
    });
    if (options?.binaryOverride) {
      spec.binary = options.binaryOverride;
    }
    if (request.extraEnv) {
      spec.env = { ...spec.env, ...request.extraEnv };
    }

    let managedTempDir: string | null = null;
    let effectiveRequest = request;
    try {
      if (
        request.outputSchema?.jsonSchema &&
        !request.outputSchema.schemaPath &&
        request.outputSchema.mode === "native"
      ) {
        managedTempDir = await mkdtemp(
          path.join(os.tmpdir(), `rw-headless-${request.provider}-`),
        );
        const schemaPath = path.join(managedTempDir, "schema.json");
        await writeFile(
          schemaPath,
          JSON.stringify(request.outputSchema.jsonSchema),
          { mode: 0o600 },
        );
        effectiveRequest = {
          ...request,
          outputSchema: {
            ...request.outputSchema,
            schemaPath,
          },
        };
      }

      const workDir = managedTempDir ?? request.workingDirectory;
      const plan = facet.buildInvocation(effectiveRequest, spec, workDir);
      const raw = await runHeadlessInvocation({
        request: effectiveRequest,
        plan,
        facet,
      });
      const output = await facet.extractFinalOutput(raw);
      return {
        provider: request.provider,
        durationMs: raw.durationMs,
        threadId: raw.threadId,
        output,
        events: raw.events,
        usage: extractUsage(raw.events),
        rawEvents: raw.rawEvents,
      };
    } finally {
      if (managedTempDir) {
        await rm(managedTempDir, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }
  }

  async checkpointResume(
    providerId: AgentProviderId,
    threadId: string,
    context: Partial<HeadlessResumeContext> = {},
  ): Promise<HeadlessResumeCheckpoint> {
    const provider = this.registry.get(providerId);
    if (!provider?.headless?.checkpointResume) {
      return {
        resumable: false,
        threadId,
        reason: "provider_resume_unsupported",
      };
    }
    return provider.headless.checkpointResume(threadId, {
      env: context.env ?? this.registry.getEnv(),
      workingDirectory: context.workingDirectory,
      allowMissingThread: context.allowMissingThread,
    });
  }

  async probeCapabilities(
    providerId: AgentProviderId,
    options?: { env?: NodeJS.ProcessEnv; forceProbe?: boolean },
  ) {
    const provider = this.registry.get(providerId);
    if (!provider?.headless) {
      return { available: false, reason: "headless_unsupported" };
    }
    if (provider.headless.probeCapabilities) {
      return provider.headless.probeCapabilities(
        this.registry.createProbeContext(options),
      );
    }
    const health = await this.registry.probeHealth(providerId, options);
    return {
      available: health.availability.status === "available",
      reason: health.availability.reason ?? undefined,
      capabilities: provider.headless.capabilities,
    };
  }
}

function extractUsage(events: readonly NormalizedHeadlessEvent[]): HeadlessUsage | null {
  let latest: HeadlessUsage | null = null;
  for (const event of events) {
    if (event.kind === "usage") {
      latest = {
        inputTokens: event.inputTokens,
        outputTokens: event.outputTokens,
        cachedInputTokens: event.cachedInputTokens,
      };
    }
  }
  return latest;
}
