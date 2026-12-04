import type { AgentCatalogModel } from "@runweave/shared/agent-model-catalog";
import {
  isRecord,
  nullablePositiveNumber,
  parseJsonObject,
  uniqueStrings,
} from "../../../agent-model-catalog/types";
import type {
  CliProbeContext,
  ModelCatalogFacet,
  ProviderCatalogProbeResult,
} from "../../types";
import { codexCliRuntimeFacet } from "./cli-runtime";

export const codexModelCatalogFacet: ModelCatalogFacet = {
  async probeCatalog(ctx: CliProbeContext): Promise<ProviderCatalogProbeResult> {
    const spec = await codexCliRuntimeFacet.resolveLaunchSpec(ctx.env, {
      mode: "probe",
    });
    const version = normalizeVersion(
      await ctx.probeRunner.runTextOrThrow(spec.binary, ["--version"], spec.env, {
        cwd: ctx.homedir,
      }),
    );
    const payload = parseJsonObject(
      await ctx.probeRunner.runTextOrThrow(
        spec.binary,
        [...spec.baseArgs, "debug", "models"],
        spec.env,
        { cwd: ctx.homedir, timeoutMs: 30_000 },
      ),
      "codex debug models",
    );
    const entries = Array.isArray(payload.models) ? payload.models : null;
    if (!entries) {
      throw new Error("codex debug models response is missing models");
    }
    return {
      ...normalizeCodexModels(entries, version),
      binaryPath: spec.resolvedPath,
    };
  },
};

export function normalizeCodexModels(
  entries: unknown[],
  version: string | null,
): ProviderCatalogProbeResult {
  const warnings: string[] = [];
  const idCounts = countModelIds(entries, "slug");
  const models: AgentCatalogModel[] = [];
  for (const entry of entries) {
    if (!isRecord(entry)) {
      warnings.push("codex catalog entry is not an object");
      continue;
    }
    const id = stringValue(entry.slug);
    if (!id || idCounts.get(id) !== 1) {
      warnings.push(
        id
          ? `codex catalog contains duplicate model id ${id}`
          : "codex catalog entry is missing slug",
      );
      continue;
    }
    const reasoningEfforts = Array.isArray(entry.supported_reasoning_levels)
      ? uniqueStrings(
          entry.supported_reasoning_levels.map((level) =>
            isRecord(level) ? level.effort : null,
          ),
        )
      : [];
    const declaredDefault = stringValue(entry.default_reasoning_level);
    models.push({
      id,
      label: stringValue(entry.display_name) ?? id,
      description: stringValue(entry.description) ?? "",
      contextWindow: nullablePositiveNumber(entry.context_window),
      defaultReasoningEffort:
        declaredDefault && reasoningEfforts.includes(declaredDefault)
          ? declaredDefault
          : null,
      reasoningEfforts,
      effortBinding: reasoningEfforts.length > 0 ? "flag" : "none",
      supportsFast: uniqueStrings(entry.additional_speed_tiers).includes("fast"),
      supportsMax: false,
    });
  }
  if (models.length === 0) {
    throw new Error("codex catalog contains no valid models");
  }
  return { version, models, warnings };
}

function countModelIds(entries: unknown[], field: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const id = stringValue(entry[field]);
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeVersion(raw: string): string | null {
  return raw.trim().split(/\r?\n/, 1)[0]?.trim() || null;
}
