import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { settingText } from "@runweave/config-node";
import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import {
  createDefaultAgentProviderRegistry,
  HeadlessProviderSelector,
  type AgentProviderRegistry,
} from "../agent-providers";
import { AgyEvolutionProvider } from "../evolution/providers/agy";
import { CodexEvolutionProvider } from "../evolution/providers/codex";
import type { EvolutionProviderAdapter } from "../evolution/providers/types";

let sharedRegistry: AgentProviderRegistry | null = null;
function getExperienceRegistry(): AgentProviderRegistry {
  if (!sharedRegistry || sharedRegistry.isClosed()) {
    sharedRegistry = createDefaultAgentProviderRegistry();
  }
  return sharedRegistry;
}

function safeSettingText(key: string): string | undefined {
  try {
    return settingText(key)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

const AGY_EXPERIENCE_MAX_PROMPT_BYTES = 160_000;
const AGY_EXPERIENCE_HARD_MAX_PROMPT_BYTES = 179_000;
const CODEX_EXPERIENCE_MAX_PROMPT_BYTES = 600_000;
const EXPERIENCE_PROVIDER_WALL_TIME_MS = 180_000;
const AGY_MODEL_EMBEDDED_EFFORT_RE = /-(?:minimal|low|medium|high|xhigh)$/iu;

export function resolveAgyExperienceEffort(model: string): "low" | undefined {
  return AGY_MODEL_EMBEDDED_EFFORT_RE.test(model.trim()) ? undefined : "low";
}

export function shouldFallbackExperienceAgyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === "provider_timeout" ||
    error.message === "provider_prompt_too_large" ||
    error.message === "provider_exit_nonzero"
  );
}

export interface ExperienceProviderBinding {
  provider: EvolutionProviderAdapter;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  outputSchemaMode: "native" | "prompt";
  maxWallTimeMs: number;
  maxPromptBytes: number;
}

export function isExperienceProviderAutoMode(): boolean {
  const pref = (
    safeSettingText("knowledge.experience.provider") || "auto"
  ).toLowerCase();
  return pref === "auto";
}

export function createCodexExperienceBinding(): ExperienceProviderBinding {
  return {
    provider: new CodexEvolutionProvider(),
    model: undefined,
    outputSchemaMode: "prompt",
    maxWallTimeMs: EXPERIENCE_PROVIDER_WALL_TIME_MS,
    maxPromptBytes: CODEX_EXPERIENCE_MAX_PROMPT_BYTES,
  };
}

export async function resolveExperienceProviderBinding(
  override?: EvolutionProviderAdapter,
  registry: AgentProviderRegistry = getExperienceRegistry(),
  promptBytes?: number,
): Promise<ExperienceProviderBinding> {
  const agyModel =
    safeSettingText("knowledge.experience.agyModel") || "gemini-4-carbon-low";
  const agyEffort = resolveAgyExperienceEffort(agyModel);
  if (override) {
    const isAgy = override.provider === "agy";
    return {
      provider: override,
      model: isAgy ? agyModel : undefined,
      ...(isAgy && agyEffort ? { effort: agyEffort } : {}),
      outputSchemaMode: isAgy ? "native" : "prompt",
      maxWallTimeMs: EXPERIENCE_PROVIDER_WALL_TIME_MS,
      maxPromptBytes: isAgy
        ? AGY_EXPERIENCE_MAX_PROMPT_BYTES
        : CODEX_EXPERIENCE_MAX_PROMPT_BYTES,
    };
  }
  const pref = (
    safeSettingText("knowledge.experience.provider") || "auto"
  ).toLowerCase();
  const selector = new HeadlessProviderSelector(registry);

  if (pref === "agy") {
    return {
      provider: new AgyEvolutionProvider(),
      model: agyModel,
      ...(agyEffort ? { effort: agyEffort } : {}),
      outputSchemaMode: "native",
      maxWallTimeMs: EXPERIENCE_PROVIDER_WALL_TIME_MS,
      maxPromptBytes: AGY_EXPERIENCE_MAX_PROMPT_BYTES,
    };
  }
  if (pref === "codex") {
    return createCodexExperienceBinding();
  }

  // Agy passes prompts via argv (180 KB hard cap): prefer Agy up to 160 KB, prefer Codex
  // stdin above 160 KB while still allowing Agy fallback up to 179 KB if Codex is absent.
  const exceedsAgyHardLimit =
    promptBytes !== undefined &&
    promptBytes > AGY_EXPERIENCE_HARD_MAX_PROMPT_BYTES;
  const prefersCodexForSize =
    promptBytes !== undefined && promptBytes > AGY_EXPERIENCE_MAX_PROMPT_BYTES;
  if (!exceedsAgyHardLimit) {
    try {
      const [selected] = await selector.select({
        mode: "auto",
        priority: prefersCodexForSize ? ["codex", "agy"] : ["agy", "codex"],
        count: 1,
      });
      if (selected?.provider === "agy") {
        return {
          provider: new AgyEvolutionProvider(),
          model: agyModel,
          ...(agyEffort ? { effort: agyEffort } : {}),
          outputSchemaMode: "native",
          maxWallTimeMs: EXPERIENCE_PROVIDER_WALL_TIME_MS,
          maxPromptBytes: prefersCodexForSize
            ? AGY_EXPERIENCE_HARD_MAX_PROMPT_BYTES
            : AGY_EXPERIENCE_MAX_PROMPT_BYTES,
        };
      }
    } catch {
      /* Fall back to default Codex binding so caller handles unavailability consistently. */
    }
  }
  return createCodexExperienceBinding();
}

export function buildExperienceProviderPrompt(
  prompt: string,
  schemaText: string,
  binding: Pick<ExperienceProviderBinding, "provider" | "outputSchemaMode">,
): string {
  if (
    binding.provider.provider === "agy" &&
    binding.outputSchemaMode === "native"
  ) {
    return `${prompt}\n注意：不要读取任何工作区文件或执行终端命令，仅基于上方待分析材料直接推理并提交最终结构化输出。`;
  }
  return `${prompt}\n仅输出符合以下 JSON Schema 的完整 JSON 对象，不要 Markdown 或额外文字：\n${schemaText}`;
}

export async function runStructuredExperiencePrompt<T>(params: {
  schema: z.ZodType<T>;
  prompt: string;
  signal: AbortSignal;
  binding: ExperienceProviderBinding;
}): Promise<T> {
  const { schema, prompt, signal, binding } = params;
  signal.throwIfAborted();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "rw-exp-llm-"));
  try {
    const outputSchemaPath = path.join(tempDir, "schema.json");
    const schemaText = JSON.stringify(
      zodToJsonSchema(schema, { $refStrategy: "none" }),
    );
    await writeFile(outputSchemaPath, schemaText, { mode: 0o600 });
    const result = await binding.provider.run({
      prompt: buildExperienceProviderPrompt(prompt, schemaText, binding),
      outputSchemaMode: binding.outputSchemaMode,
      outputSchemaPath,
      workingDirectory: tempDir,
      model: binding.model,
      effort: binding.effort,
      maxWallTimeMs: binding.maxWallTimeMs,
      maxOutputBytes: 512_000,
      signal,
    });
    return schema.parse(result.output);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
