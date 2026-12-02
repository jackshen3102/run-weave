import {
  resolveAgyAuthEnvironment,
  resolveAgyConfiguration,
} from "@runweave/config-node/agy";
import type { AgentCatalogModel } from "@runweave/shared/agent-model-catalog";
import type {
  CliProbeContext,
  ModelCatalogFacet,
  ProviderCatalogProbeResult,
} from "../../types";
import { agyCliRuntimeFacet } from "./cli-runtime";

const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
const AGY_MODELS_TIMEOUT_MS = 30_000;

export const agyModelCatalogFacet: ModelCatalogFacet = {
  async probeCatalog(ctx: CliProbeContext): Promise<ProviderCatalogProbeResult> {
    const { authMode, effectiveAuthSource } = resolveAgyConfiguration(ctx.env);
    const spec = await agyCliRuntimeFacet.resolveLaunchSpec(ctx.env, {
      mode: "probe",
    });
    const versionOutput = await ctx.probeRunner.runTextOrThrow(
      spec.binary,
      ["--version"],
      spec.env,
      { cwd: ctx.homedir },
    );
    const version = normalizeVersion(versionOutput);
    const modelsOutput = await ctx.probeRunner.runTextOrThrow(
      spec.binary,
      ["models"],
      spec.env,
      { cwd: ctx.homedir, timeoutMs: AGY_MODELS_TIMEOUT_MS },
    );
    return {
      ...parseAgyModelsOutput(modelsOutput, version),
      binaryPath: spec.resolvedPath,
      authMode,
      effectiveAuthSource,
      providerMeta: {
        authMode,
        effectiveAuthSource,
      },
    };
  },

  getCachePartitionKey(source: NodeJS.ProcessEnv): string | null {
    try {
      return resolveAgyAuthEnvironment(source).effectiveAuthSource;
    } catch {
      return null;
    }
  },

  getCatalogMetadata(source: NodeJS.ProcessEnv) {
    try {
      const { authMode, effectiveAuthSource } = resolveAgyAuthEnvironment(source);
      return {
        authMode,
        effectiveAuthSource,
        providerMeta: {
          authMode,
          effectiveAuthSource,
        },
      };
    } catch {
      return {};
    }
  },
};

export function parseAgyModelsOutput(
  output: string,
  version: string | null,
): ProviderCatalogProbeResult {
  const models: AgentCatalogModel[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/^.*\r/, "").trim();
    if (!line || line.startsWith("Fetching available models")) continue;
    const match = /^([a-z0-9][a-z0-9._-]+)\s+(.+)$/i.exec(line);
    if (!match) continue;
    const id = match[1]!.trim();
    const label = match[2]!.trim();
    if (seen.has(id)) {
      warnings.push(`agy catalog contains duplicate model id ${id}`);
      continue;
    }
    seen.add(id);
    const effortMatch = /-(low|medium|high|xhigh|max)$/i.exec(id);
    const bakedEffort = effortMatch?.[1]?.toLowerCase() ?? null;
    models.push({
      id,
      label: label || id,
      description: "",
      contextWindow: null,
      defaultReasoningEffort: bakedEffort ?? "medium",
      reasoningEfforts: bakedEffort ? [bakedEffort] : [...AGY_EFFORTS],
      effortBinding: bakedEffort ? "baked_in_model_id" : "flag",
      supportsFast: false,
      supportsMax: true,
    });
  }

  if (models.length === 0) {
    throw new Error("agy models returned no valid models");
  }
  return { version, models, warnings };
}

function normalizeVersion(raw: string): string | null {
  const match = raw.trim().match(/v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match?.[1] ?? null;
}
