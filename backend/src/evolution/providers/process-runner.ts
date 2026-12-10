import path from "node:path";
import {
  normalizeAgentProviderId,
  type AgentProviderId,
} from "@runweave/shared/agent-providers";
import { createDefaultAgentProviderRegistry } from "../../agent-providers";
import { runHeadlessInvocation } from "../../agent-providers/headless/process-runner";
import { parseAgyStdoutJson } from "../../agent-providers/providers/agy/headless";
import { resolveProviderBinary } from "./launch";
import type {
  EvolutionProviderName,
  EvolutionProviderRequest,
  EvolutionProviderResult,
} from "./types";

export { parseAgyStdoutJson };

export async function runProviderProcess(params: {
  provider: EvolutionProviderName;
  binary: string;
  args: string[];
  request: EvolutionProviderRequest;
  env?: NodeJS.ProcessEnv;
}): Promise<EvolutionProviderResult> {
  const canonical: AgentProviderId =
    normalizeAgentProviderId(params.provider) ?? "codex";
  const registry = createDefaultAgentProviderRegistry(params.env ?? process.env);
  try {
    const entry = registry.get(canonical);
    if (!entry?.headless) {
      throw new Error(`provider_headless_unsupported:${canonical}`);
    }
    const spec = await entry.cliRuntime.resolveLaunchSpec(
      params.env ?? process.env,
      {
        mode: "headless",
        mcpBearerToken: params.request.mcp?.bearerToken,
      },
    );
    const isAgy = canonical === "agy";
    const outputFile = isAgy
      ? undefined
      : path.join(params.request.workingDirectory, "last-message.json");
    const command = resolveProviderBinary(
      params.provider,
      params.binary,
      params.env ?? process.env,
    );
    const plan = {
      command,
      args: isAgy
        ? params.args
        : [...params.args, "--output-last-message", outputFile!, "-"],
      env: spec.env,
      cwd: params.request.workingDirectory,
      stdinText: isAgy ? undefined : params.request.prompt,
      outputFile,
      streamMode: isAgy ? ("json" as const) : ("jsonl" as const),
    };
    const raw = await runHeadlessInvocation({
      request: {
        provider: canonical,
        prompt: params.request.prompt,
        workingDirectory: params.request.workingDirectory,
        sandboxPolicy: "full_access",
        model: params.request.model,
        effort: params.request.effort,
        mcp: params.request.mcp,
        limits: {
          maxWallTimeMs: params.request.maxWallTimeMs,
          maxOutputBytes: params.request.maxOutputBytes,
        },
        signal: params.request.signal,
      },
      plan,
      facet: entry.headless,
    });
    const output = await entry.headless.extractFinalOutput(raw);
    return {
      provider: params.provider,
      durationMs: raw.durationMs,
      events: raw.rawEvents,
      normalizedEvents: raw.events,
      output,
    };
  } finally {
    await registry.dispose().catch(() => undefined);
  }
}
