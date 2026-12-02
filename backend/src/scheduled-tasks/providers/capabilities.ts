import { settingText } from "@runweave/config-node";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import type {
  ScheduledExecutionPolicy,
  ScheduledTaskCapabilities,
} from "@runweave/shared/scheduled-tasks";
import {
  createDefaultAgentProviderRegistry,
  HeadlessExecutionService,
  type AgentProviderRegistry,
  type HeadlessSandboxPolicy,
} from "../../agent-providers";
import { AgyScheduledTaskProvider } from "./agy";
import { CodexScheduledTaskProvider } from "./codex";
import type { ScheduledProviderAdapter } from "./types";

export function detectCodexScheduledFeatures(help: string): {
  autoReview: boolean;
  fullAccess: boolean;
} {
  return {
    autoReview: help.includes("--approve-for-me"),
    fullAccess: help.includes("danger-full-access"),
  };
}

export function codexScheduledExecutionPolicies(
  help: string,
): ScheduledExecutionPolicy[] {
  const features = detectCodexScheduledFeatures(help);
  return [
    "sandbox",
    ...(features.autoReview ? (["auto-review"] as const) : []),
    ...(features.fullAccess ? (["full-access"] as const) : []),
  ];
}

function toScheduledPolicies(
  policies: readonly HeadlessSandboxPolicy[] | undefined,
): ScheduledExecutionPolicy[] {
  const result: ScheduledExecutionPolicy[] = [];
  if (!policies || policies.includes("workspace_write") || policies.includes("read_only")) {
    result.push("sandbox");
  }
  if (policies?.includes("auto_review")) result.push("auto-review");
  if (policies?.includes("full_access")) result.push("full-access");
  return result.length > 0 ? result : ["sandbox"];
}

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

    const codexPolicies = toScheduledPolicies(
      codexProbe.capabilities?.supportedSandboxPolicies,
    );
    const codexAvailable = codexProbe.available;
    if (codexAvailable) {
      const codexBinary = settingText("agents.codex.binary")?.trim() || "codex";
      adapters.set(
        "codex",
        new CodexScheduledTaskProvider(
          codexBinary,
          codexPolicies.includes("auto-review"),
          codexPolicies.includes("full-access"),
          registry,
        ),
      );
    }

    const agyPolicies = toScheduledPolicies(
      agyProbe.capabilities?.supportedSandboxPolicies,
    );
    const agyAvailable = agyProbe.available;
    if (agyAvailable) {
      let agyBinary = "agy";
      try {
        agyBinary = resolveAgyConfiguration(env).binary;
      } catch {
        agyBinary = "agy";
      }
      adapters.set(
        "agy",
        new AgyScheduledTaskProvider(
          agyBinary,
          agyPolicies.includes("auto-review"),
          agyPolicies.includes("full-access"),
          registry,
        ),
      );
    }

    return {
      adapters,
      capabilities: [
        {
          provider: "codex",
          available: codexAvailable,
          executionPolicies: codexPolicies,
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
          executionPolicies: agyPolicies,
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
