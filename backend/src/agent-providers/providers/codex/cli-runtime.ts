import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { settingText } from "@runweave/config-node";
import { AGENT_PROVIDER_MANIFESTS } from "@runweave/shared/agent-providers";
import type {
  InboxLiveCheckFact,
  InboxLiveCheckResult,
  InboxLiveCheckState,
} from "@runweave/shared/knowledge-inbox";
import type { RuntimeStatusItem } from "@runweave/shared/runtime-status";
import {
  appendUserToolchainPathEntries,
  buildSanitizedCliEnv,
  detectCliPackageManager,
  isRegularFileSync,
  parseNumericVersion,
  prependPathEntry,
  resolveExecutablePath,
  resolveWindowsCodexBinary,
} from "../../probe-runner";
import {
  availableState,
  unavailableState,
  type CliHealthProbeResult,
  type CliLaunchSpec,
  type CliProbeContext,
  type CliRuntimeFacet,
  type CliToolchainInspectionResult,
} from "../../types";

const CODEX_SKIP_UPDATE_ON_STARTUP_ARGS = [
  "-c",
  "check_for_update_on_startup=false",
];
const CODEX_EXTRA_ENV_KEYS = ["CODEX_HOME"] as const;
const TOOLKIT_PROBE_TIMEOUT_MS = 15_000;
const TOOLKIT_MAX_OUTPUT_BYTES = 64 * 1_024;
const PASSED_TTL_MS = 60_000;
const BLOCKED_TTL_MS = 15_000;
const MAX_DIRECTORY_FILES = 5_000;
const MAX_DIRECTORY_BYTES = 64 * 1_024 * 1_024;

interface PluginListEntry {
  pluginId?: unknown;
  version?: unknown;
  source?: { path?: unknown };
  marketplaceSource?: { source?: unknown; sourceType?: unknown };
}

function readConfiguredCodexBinary(): string | null {
  try {
    return settingText("agents.codex.binary")?.trim() || null;
  } catch {
    return null;
  }
}

function resolveNvmCodexCandidates(nodeVersionsDir: string): string[] {
  try {
    return readdirSync(nodeVersionsDir)
      .map((entry) => path.join(nodeVersionsDir, entry, "bin", "codex"))
      .sort((left, right) => readMtimeMs(right) - readMtimeMs(left));
  } catch {
    return [];
  }
}

function readMtimeMs(filePath: string): number {
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function resolveCodexBinaryCandidates(source: NodeJS.ProcessEnv): string[] {
  const homeDir = os.homedir();
  const pathCandidates = (source.PATH ?? "")
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.join(entry, "codex"));
  return Array.from(
    new Set([
      ...pathCandidates,
      path.join(homeDir, ".volta", "bin", "codex"),
      path.join(homeDir, ".local", "bin", "codex"),
      path.join(homeDir, ".npm-global", "bin", "codex"),
      ...resolveNvmCodexCandidates(path.join(homeDir, ".nvm", "versions", "node")),
    ]),
  );
}

export function resolveCodexBinarySync(source: NodeJS.ProcessEnv): {
  binary: string;
  resolvedPath: string | null;
} {
  const configured = readConfiguredCodexBinary();
  if (process.platform === "win32") {
    const command = resolveWindowsCodexBinary(configured || "codex", source);
    return {
      binary: command,
      resolvedPath: isRegularFileSync(command) ? command : null,
    };
  }
  if (configured && existsSync(configured) && isRegularFileSync(configured)) {
    return { binary: configured, resolvedPath: configured };
  }
  if (configured) {
    return { binary: configured, resolvedPath: null };
  }
  for (const candidate of resolveCodexBinaryCandidates(source)) {
    if (existsSync(candidate) && isRegularFileSync(candidate)) {
      return { binary: candidate, resolvedPath: candidate };
    }
  }
  return { binary: "codex", resolvedPath: null };
}

export const codexCliRuntimeFacet: CliRuntimeFacet = {
  async resolveLaunchSpec(source, options): Promise<CliLaunchSpec> {
    const { binary, resolvedPath: syncResolved } = resolveCodexBinarySync(source);
    const resolvedPath =
      syncResolved ?? (await resolveExecutablePath(binary, source));
    const effectiveBinary = resolvedPath ?? binary;
    const overrides: Record<string, string | undefined> = {};
    if (options?.mcpBearerToken) {
      overrides.RUNWEAVE_EVOLUTION_MCP_TOKEN = options.mcpBearerToken;
    }
    let sanitized = buildSanitizedCliEnv(source, CODEX_EXTRA_ENV_KEYS, overrides);
    if (resolvedPath) {
      sanitized = prependPathEntry(sanitized, path.dirname(resolvedPath));
    }
    sanitized = appendUserToolchainPathEntries(sanitized, source);
    return {
      binary: effectiveBinary,
      resolvedPath,
      env: sanitized,
      baseArgs: [...CODEX_SKIP_UPDATE_ON_STARTUP_ARGS],
      configDirectory: sanitized.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"),
    };
  },

  async probeHealth(ctx: CliProbeContext): Promise<CliHealthProbeResult> {
    const manifest = AGENT_PROVIDER_MANIFESTS.codex;
    const spec = await this.resolveLaunchSpec(ctx.env, { mode: "probe" });
    const command = readConfiguredCodexBinary() ?? manifest.defaultBinary;
    const result = await ctx.probeRunner.run(spec.binary, ["--version"], spec.env, {
      cwd: ctx.homedir,
    });
    const version = result.reason ? null : parseNumericVersion(result.stdout);
    const availability = result.reason
      ? unavailableState(result.reason)
      : version
        ? availableState()
        : unavailableState("version_unrecognized");
    const installed = spec.resolvedPath !== null && result.reason !== "cli_missing";
    const { packageManager, upgradeCommand } = await detectCliPackageManager(
      spec.resolvedPath,
      manifest.knownNpmPackages,
    );
    return {
      provider: "codex",
      command,
      binaryPath: spec.resolvedPath,
      installed,
      version: installed ? version : null,
      availability,
      packageManager,
      upgradeCommand,
    };
  },

  async inspectToolchain(
    ctx: CliProbeContext,
  ): Promise<CliToolchainInspectionResult[]> {
    const check = await inspectCodexToolkitCache(this, ctx);
    return [
      {
        id: "backend.agent-toolchain.toolkit",
        label: "Toolkit 内容一致性",
        check,
        runtimeItem: toRuntimeItem(
          "backend.agent-toolchain.toolkit",
          "Toolkit 内容一致性",
          check,
        ),
      },
    ];
  },
};

async function inspectCodexToolkitCache(
  runtime: CliRuntimeFacet,
  ctx: CliProbeContext,
): Promise<InboxLiveCheckResult> {
  const spec = await runtime.resolveLaunchSpec(ctx.env, { mode: "probe" });
  const command = await ctx.probeRunner.run(
    spec.binary,
    ["plugin", "list", "--marketplace", "runweave", "--json"],
    spec.env,
    {
      timeoutMs: TOOLKIT_PROBE_TIMEOUT_MS,
      maxOutputBytes: TOOLKIT_MAX_OUTPUT_BYTES,
    },
  );
  if (command.reason === "cli_missing") {
    return makeCheckResult("unsupported", "当前节点未安装 Codex CLI", [], PASSED_TTL_MS);
  }
  if (command.reason) {
    const summary =
      command.reason === "probe_timeout"
        ? "现场检查超过 15 秒，未得出结论"
        : command.reason === "probe_output_limit"
          ? "现场检查输出超过安全上限"
          : "读取 Codex Toolkit 安装状态失败";
    return makeCheckResult("blocked", summary, [], BLOCKED_TTL_MS);
  }
  let entry: PluginListEntry | undefined;
  try {
    const parsed = JSON.parse(command.stdout.trim()) as { installed?: unknown };
    entry = Array.isArray(parsed.installed)
      ? (parsed.installed as PluginListEntry[]).find(
          (item) => item.pluginId === "toolkit@runweave",
        )
      : undefined;
  } catch {
    return makeCheckResult(
      "blocked",
      "Codex plugin list 返回了无法识别的结果",
      [],
      BLOCKED_TTL_MS,
    );
  }
  if (!entry || typeof entry.version !== "string") {
    return makeCheckResult("unsupported", "当前节点未安装 Runweave Toolkit", [], PASSED_TTL_MS);
  }
  const sourcePath = entry.source?.path;
  const marketplacePath = entry.marketplaceSource?.source;
  if (typeof sourcePath !== "string" || typeof marketplacePath !== "string") {
    return makeCheckResult(
      "blocked",
      "Toolkit 来源信息不完整",
      [{ id: "toolkit.version", label: "版本", value: entry.version }],
      BLOCKED_TTL_MS,
    );
  }
  try {
    const [source, marketplace] = await Promise.all([
      realpath(sourcePath),
      realpath(marketplacePath),
    ]);
    if (!isWithin(source, marketplace)) {
      return makeCheckResult(
        "failed",
        "Toolkit 安装来源不属于已登记 marketplace",
        [{ id: "toolkit.version", label: "版本", value: entry.version }],
        BLOCKED_TTL_MS,
      );
    }
    const codexHome = spec.configDirectory || path.join(ctx.homedir, ".codex");
    const cache = path.join(codexHome, "plugins", "cache", "runweave", "toolkit", entry.version);
    const [cachePath, cacheRoot] = await Promise.all([
      realpath(cache),
      realpath(path.join(codexHome, "plugins", "cache", "runweave", "toolkit")),
    ]);
    if (!isWithin(cachePath, cacheRoot)) {
      return makeCheckResult(
        "failed",
        "Toolkit cache 不属于受管目录",
        [{ id: "toolkit.version", label: "版本", value: entry.version }],
        BLOCKED_TTL_MS,
      );
    }
    const comparison = await compareDirectories(source, cachePath);
    const facts: InboxLiveCheckFact[] = [
      { id: "toolkit.version", label: "版本", value: entry.version },
      {
        id: "toolkit.source",
        label: "来源类型",
        value:
          typeof entry.marketplaceSource?.sourceType === "string"
            ? safeText(entry.marketplaceSource.sourceType, 80)
            : "unknown",
      },
      { id: "toolkit.files", label: "检查文件数", value: String(comparison.files) },
      { id: "toolkit.differences", label: "内容差异数", value: String(comparison.differences) },
    ];
    return makeCheckResult(
      comparison.differences === 0 ? "passed" : "failed",
      comparison.differences === 0
        ? "Toolkit source 与 cache 内容一致"
        : "Toolkit source 与 cache 内容不一致",
      facts,
      comparison.differences === 0 ? PASSED_TTL_MS : BLOCKED_TTL_MS,
    );
  } catch {
    return makeCheckResult(
      "blocked",
      "无法读取 Toolkit source 或 cache",
      [{ id: "toolkit.version", label: "版本", value: entry.version }],
      BLOCKED_TTL_MS,
    );
  }
}

function makeCheckResult(
  state: InboxLiveCheckState,
  summary: string,
  facts: InboxLiveCheckFact[],
  validForMs: number,
): InboxLiveCheckResult {
  return {
    runId: randomUUID(),
    state,
    observedAt: Date.now(),
    summary: safeText(summary, 240),
    facts: facts.slice(0, 12).map((fact) => ({
      id: safeText(fact.id, 80),
      label: safeText(fact.label, 80),
      value: safeText(fact.value, 240),
    })),
    validForMs,
  };
}

function toRuntimeItem(
  id: string,
  label: string,
  result: InboxLiveCheckResult,
): RuntimeStatusItem {
  return {
    id,
    capabilityId: "agent-toolchain",
    label,
    state:
      result.state === "passed"
        ? "healthy"
        : result.state === "failed"
          ? "unhealthy"
          : result.state === "unsupported"
            ? "unconfigured"
            : "blocked",
    summary: result.summary,
    observedAt: result.observedAt,
    dependsOn: ["backend.process"],
    recovery: null,
    facts: result.facts.map((fact) => ({
      ...fact,
      kind: "text" as const,
      copyable: false,
    })),
    navigation: null,
  };
}

function safeText(value: string, max: number): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 ? " " : character;
  })
    .join("")
    .trim()
    .slice(0, max);
}

function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

async function compareDirectories(
  source: string,
  cache: string,
): Promise<{ files: number; differences: number }> {
  const [left, right] = await Promise.all([
    directoryManifest(source),
    directoryManifest(cache),
  ]);
  const names = new Set([...left.keys(), ...right.keys()]);
  let differences = 0;
  for (const name of names) {
    if (left.get(name) !== right.get(name)) differences += 1;
  }
  return { files: names.size, differences };
}

async function directoryManifest(root: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  let bytes = 0;
  const visit = async (relative = ""): Promise<void> => {
    const entries = await readdir(path.join(root, relative), {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const name = path.join(relative, entry.name);
      const target = path.join(root, name);
      if (entry.isDirectory()) {
        await visit(name);
        continue;
      }
      if (result.size >= MAX_DIRECTORY_FILES) {
        throw new Error("toolkit_directory_file_limit");
      }
      const stat = await lstat(target);
      if (!stat.isFile()) {
        throw new Error("toolkit_directory_non_file");
      }
      bytes += stat.size;
      if (bytes > MAX_DIRECTORY_BYTES) {
        throw new Error("toolkit_directory_size_limit");
      }
      const digest = createHash("sha256")
        .update(await readFile(target))
        .digest("hex");
      result.set(name, `${stat.mode & 0o111}:${digest}`);
    }
  };
  await visit();
  return result;
}
