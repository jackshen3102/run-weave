import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { settingText } from "@runweave/config-node";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import type { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import { AgyEvolutionProvider } from "../evolution/providers/agy";
import { CodexEvolutionProvider } from "../evolution/providers/codex";
import type { EvolutionProviderAdapter } from "../evolution/providers/types";

let cachedAgyProbe: {
  configuredBinary: string;
  resolvedBinary: string | null;
  checkedAt: number;
} | null = null;

const exec = promisify(execFile);

async function probeAgyBinary(candidate: string): Promise<boolean> {
  return exec(candidate, ["--version"], {
    timeout: 3_000,
    windowsHide: true,
  }).then(
    () => true,
    () => false,
  );
}

/** Resolve bare "agy" across Electron GUI minimal PATH by checking standard user-local installs. */
async function resolveAvailableAgyBinary(
  configuredBinary: string,
): Promise<string | null> {
  const now = Date.now();
  if (
    cachedAgyProbe &&
    cachedAgyProbe.configuredBinary === configuredBinary &&
    now - cachedAgyProbe.checkedAt < 60_000
  ) {
    return cachedAgyProbe.resolvedBinary;
  }
  const candidates = [configuredBinary];
  if (
    configuredBinary === "agy" &&
    !path.isAbsolute(configuredBinary) &&
    process.platform !== "win32"
  ) {
    const home = os.homedir();
    candidates.push(
      path.join(home, ".local", "bin", "agy"),
      path.join(home, ".runweave", "agy-guard", "bin", "agy"),
    );
  }
  let resolvedBinary: string | null = null;
  for (const candidate of candidates) {
    if (await probeAgyBinary(candidate)) {
      resolvedBinary = candidate;
      break;
    }
  }
  cachedAgyProbe = { configuredBinary, resolvedBinary, checkedAt: now };
  return resolvedBinary;
}

function safeSettingText(key: string): string | undefined {
  try {
    return settingText(key)?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface ExperienceProviderBinding {
  provider: EvolutionProviderAdapter;
  model?: string;
  outputSchemaMode: "native" | "prompt";
  maxWallTimeMs: number;
}

export async function resolveExperienceProviderBinding(
  override?: EvolutionProviderAdapter,
): Promise<ExperienceProviderBinding> {
  if (override) {
    const isAgy = override.provider === "agy";
    const configuredModel =
      safeSettingText("knowledge.experience.agyModel") || "gemini-4-carbon-low";
    return {
      provider: override,
      model: isAgy ? configuredModel : undefined,
      outputSchemaMode: isAgy ? "native" : "prompt",
      maxWallTimeMs: isAgy ? 120_000 : 90_000,
    };
  }
  const pref = (
    safeSettingText("knowledge.experience.provider") || "auto"
  ).toLowerCase();
  const agyModel =
    safeSettingText("knowledge.experience.agyModel") || "gemini-4-carbon-low";
  let agyBinary = "agy";
  try {
    agyBinary = resolveAgyConfiguration().binary;
  } catch {
    agyBinary = "agy";
  }

  const resolvedAgyBinary =
    pref === "agy" || pref === "auto"
      ? await resolveAvailableAgyBinary(agyBinary)
      : null;

  if (pref === "agy" || (pref === "auto" && resolvedAgyBinary)) {
    return {
      provider: new AgyEvolutionProvider(resolvedAgyBinary ?? agyBinary),
      model: agyModel,
      outputSchemaMode: "native",
      maxWallTimeMs: 120_000,
    };
  }
  return {
    provider: new CodexEvolutionProvider(),
    model: undefined,
    outputSchemaMode: "prompt",
    maxWallTimeMs: 90_000,
  };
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
      maxWallTimeMs: binding.maxWallTimeMs,
      maxOutputBytes: 512_000,
      signal,
    });
    return schema.parse(result.output);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
