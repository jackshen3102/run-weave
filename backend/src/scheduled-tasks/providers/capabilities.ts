import { settingText } from "@runweave/config-node";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  ScheduledExecutionPolicy,
  ScheduledTaskCapabilities,
} from "@runweave/shared/scheduled-tasks";
import { buildAgyProcessEnvironment, resolveAgyConfiguration } from "@runweave/config-node/agy";
import { AgyScheduledTaskProvider } from "./agy";
import { CodexScheduledTaskProvider } from "./codex";
import type { ScheduledProviderAdapter } from "./types";

const execFileAsync = promisify(execFile);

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

export async function probeScheduledProviders(env: NodeJS.ProcessEnv): Promise<{
  capabilities: ScheduledTaskCapabilities["providers"];
  adapters: Map<string, ScheduledProviderAdapter>;
}> {
  const codexBinary = settingText("agents.codex.binary")?.trim() || "codex";
  let codexAvailable = false;
  let codexReason: string | undefined;
  let autoReviewSupported = false;
  let fullAccessSupported = false;
  let continuationSupported = false;
  let executionPolicies: ScheduledExecutionPolicy[] = ["sandbox"];
  try {
    await execFileAsync(codexBinary, ["--version"], { timeout: 10_000, env });
    await execFileAsync(codexBinary, ["login", "status"], {
      timeout: 10_000,
      env,
    });
    const { stdout } = await execFileAsync(codexBinary, ["exec", "--help"], {
      timeout: 10_000,
      env,
    });
    if (!stdout.includes("--output-schema"))
      throw new Error("structured_result_unsupported");
    const features = detectCodexScheduledFeatures(stdout);
    autoReviewSupported = features.autoReview;
    fullAccessSupported = features.fullAccess;
    executionPolicies = codexScheduledExecutionPolicies(stdout);
    codexAvailable = true;
    try {
      const resume = await execFileAsync(
        codexBinary,
        ["exec", "resume", "--help"],
        { timeout: 10_000, env },
      );
      continuationSupported =
        resume.stdout.includes("--output-schema") &&
        resume.stdout.includes("--json");
    } catch {
      /* Initial execution remains available on older CLIs. */
    }
  } catch {
    codexReason =
      "Codex CLI is unavailable, unauthenticated, or missing structured result support";
  }
  const adapters = new Map<string, ScheduledProviderAdapter>();
  if (codexAvailable)
    adapters.set(
      "codex",
      new CodexScheduledTaskProvider(
        codexBinary,
        autoReviewSupported,
        fullAccessSupported,
      ),
    );
  let agyAvailable = false;
  let agyReason: string | undefined;
  let agyAutoReviewSupported = false;
  let agyFullAccessSupported = false;
  let agyContinuationSupported = false;
  let agyExecutionPolicies: ScheduledExecutionPolicy[] = ["sandbox"];
  try {
    const agyBinary = resolveAgyConfiguration(env).binary;
    const agyEnv = buildAgyProcessEnvironment(env);
    await execFileAsync(agyBinary, ["--version"], { timeout: 10_000, env: agyEnv });
    const { stdout, stderr } = await execFileAsync(agyBinary, ["--help"], { timeout: 10_000, env: agyEnv });
    const helpOutput = `${stdout ?? ""}\n${stderr ?? ""}`;
    if (!helpOutput.includes("--json-schema") || !helpOutput.includes("--output-format")) {
      throw new Error("structured_result_unsupported");
    }
    agyAutoReviewSupported = helpOutput.includes("--mode");
    agyFullAccessSupported = helpOutput.includes("--dangerously-skip-permissions");
    agyContinuationSupported = helpOutput.includes("--resume");
    agyExecutionPolicies = [
      ...(helpOutput.includes("--sandbox") ? (["sandbox"] as const) : []),
      ...(agyAutoReviewSupported ? (["auto-review"] as const) : []),
      ...(agyFullAccessSupported ? (["full-access"] as const) : []),
    ];
    if (agyExecutionPolicies.length === 0) agyExecutionPolicies = ["sandbox"];
    agyAvailable = true;
    adapters.set(
      "agy",
      new AgyScheduledTaskProvider(agyBinary, agyAutoReviewSupported, agyFullAccessSupported),
    );
  } catch {
    agyReason = "AGY CLI is unavailable or missing structured result support";
  }
  return {
    adapters,
    capabilities: [
      {
        provider: "codex",
        available: codexAvailable,
        executionPolicies,
        continuation: continuationSupported,
        ...(codexReason ? { reason: codexReason } : {}),
      },
      {
        provider: "agy",
        available: agyAvailable,
        executionPolicies: agyExecutionPolicies,
        continuation: agyContinuationSupported,
        ...(agyReason ? { reason: agyReason } : {}),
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
}
