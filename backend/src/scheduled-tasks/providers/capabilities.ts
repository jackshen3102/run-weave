import type { ScheduledTaskCapabilities } from "@runweave/shared/scheduled-tasks";
import {
  createDefaultAgentProviderRegistry,
  HeadlessExecutionService,
  type AgentProviderRegistry,
} from "../../agent-providers";
import { AgyScheduledTaskProvider } from "./agy";
import { CodexScheduledTaskProvider } from "./codex";
import type { ScheduledProviderAdapter } from "./types";

export async function probeScheduledProviders(
  env: NodeJS.ProcessEnv,
  registry?: AgentProviderRegistry,
): Promise<{
  capabilities: ScheduledTaskCapabilities["providers"];
  adapters: Map<string, ScheduledProviderAdapter>;
}> {
  const ownsRegistry = !registry;
  const effectiveRegistry = registry ?? createDefaultAgentProviderRegistry(env);
  try {
    const headless = new HeadlessExecutionService(effectiveRegistry);
    const [codexProbe, agyProbe] = await Promise.all([
      headless.probeCapabilities("codex", { env }),
      headless.probeCapabilities("agy", { env }),
    ]);

    const adapters = new Map<string, ScheduledProviderAdapter>();

    const codexAvailable = codexProbe.available;
    if (codexAvailable) {
      adapters.set("codex", new CodexScheduledTaskProvider(undefined, registry));
    }

    const agyAvailable = agyProbe.available;
    if (agyAvailable) {
      adapters.set("agy", new AgyScheduledTaskProvider(undefined, registry));
    }

    return {
      adapters,
      capabilities: [
        {
          provider: "codex",
          available: codexAvailable,
          continuation: Boolean(codexProbe.capabilities?.supportsResume),
          ...(!codexAvailable
            ? {
                reason:
                  "Codex CLI is unavailable, unauthenticated, or missing structured result support",
              }
            : {}),
        },
        {
          provider: "agy",
          available: agyAvailable,
          continuation: Boolean(agyProbe.capabilities?.supportsResume),
          ...(!agyAvailable
            ? {
                reason:
                  "AGY CLI is unavailable or missing structured result support",
              }
            : {}),
        },
        {
          provider: "trae",
          available: false,
          reason:
            "TraeX persistent background execution has not passed the recovery gate",
        },
        {
          provider: "pi",
          available: false,
          reason:
            "Pi persistent background execution has not passed the recovery gate",
        },
      ],
    };
  } finally {
    if (ownsRegistry) {
      await effectiveRegistry.dispose().catch(() => undefined);
    }
  }
}
