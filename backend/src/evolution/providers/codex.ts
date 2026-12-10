import {
  createDefaultAgentProviderRegistry,
  HeadlessExecutionService,
} from "../../agent-providers";
import type {
  EvolutionProviderAdapter,
  EvolutionProviderRequest,
  EvolutionProviderResult,
} from "./types";

const EVOLUTION_DISABLED_FEATURES = [
  "apps",
  "browser_use",
  "computer_use",
  "hooks",
  "image_generation",
  "in_app_browser",
  "memories",
  "multi_agent",
  "plugins",
  "shell_tool",
  "tool_suggest",
] as const;

export class CodexEvolutionProvider implements EvolutionProviderAdapter {
  readonly provider = "codex" as const;

  constructor(private readonly binary?: string) {}

  async run(request: EvolutionProviderRequest): Promise<EvolutionProviderResult> {
    const registry = createDefaultAgentProviderRegistry();
    try {
      const service = new HeadlessExecutionService(registry);
      const res = await service.run(
        {
          provider: "codex",
          prompt: request.prompt,
          workingDirectory: request.workingDirectory,
          sandboxPolicy: "full_access",
          model: request.model,
          effort: request.effort,
          outputSchema: {
            schemaPath: request.outputSchemaPath,
            mode: request.outputSchemaMode ?? "native",
          },
          mcp: request.mcp,
          isolation: {
            ephemeral: true,
            ignoreUserConfig: true,
            ignoreRules: true,
            disableFeatures: EVOLUTION_DISABLED_FEATURES,
          },
          limits: {
            maxWallTimeMs: request.maxWallTimeMs,
            maxOutputBytes: request.maxOutputBytes,
          },
          signal: request.signal,
        },
        { binaryOverride: this.binary },
      );
      return {
        provider: "codex",
        durationMs: res.durationMs,
        events: res.rawEvents,
        normalizedEvents: res.events,
        output: res.output,
      };
    } finally {
      await registry.dispose().catch(() => undefined);
    }
  }
}
