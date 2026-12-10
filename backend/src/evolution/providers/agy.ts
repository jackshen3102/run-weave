import {
  createDefaultAgentProviderRegistry,
  HeadlessExecutionService,
} from "../../agent-providers";
import type {
  EvolutionProviderAdapter,
  EvolutionProviderRequest,
  EvolutionProviderResult,
} from "./types";

export class AgyEvolutionProvider implements EvolutionProviderAdapter {
  readonly provider = "agy" as const;

  constructor(private readonly binary?: string) {}

  async run(request: EvolutionProviderRequest): Promise<EvolutionProviderResult> {
    const registry = createDefaultAgentProviderRegistry();
    try {
      const service = new HeadlessExecutionService(registry);
      const res = await service.run(
        {
          provider: "agy",
          prompt: request.prompt,
          workingDirectory: request.workingDirectory,
          sandboxPolicy: "full_access",
          model: request.model,
          effort: request.effort,
          outputSchema: {
            schemaPath: request.outputSchemaPath,
            mode: request.outputSchemaMode ?? "native",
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
        provider: "agy",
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
