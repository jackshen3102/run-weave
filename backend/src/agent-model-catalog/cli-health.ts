import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { settingText } from "@runweave/config-node";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import type {
  AgentCliId,
  AgentCliPackageManager,
} from "@runweave/shared/agent-model-catalog";
import { resolveExecutableFromPath } from "../terminal/tmux/internals";

const VERSION_PROBE_TIMEOUT_MS = 5_000;
const VERSION_PROBE_MAX_BUFFER = 512 * 1024;

export interface AgentCliSpec {
  id: AgentCliId;
  label: string;
  resolveBinary: (env: NodeJS.ProcessEnv) => string;
  docsUrl: string | null;
  knownNpmPackages: readonly string[];
}

export const AGENT_CLI_SPECS: readonly AgentCliSpec[] = [
  {
    id: "agy",
    label: "Antigravity CLI (agy)",
    resolveBinary: (env) => resolveAgyConfiguration(env).binary,
    docsUrl: null,
    knownNpmPackages: [],
  },
  {
    id: "codex",
    label: "Codex CLI",
    resolveBinary: () => settingText("agents.codex.binary") ?? "codex",
    docsUrl: "https://github.com/openai/codex",
    knownNpmPackages: ["@openai/codex"],
  },
  {
    id: "claude",
    label: "Claude Code CLI",
    resolveBinary: () => settingText("agents.claude.binary") ?? "claude",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/setup",
    knownNpmPackages: ["@anthropic-ai/claude-code"],
  },
  {
    id: "pi",
    label: "Pi Coding Agent",
    resolveBinary: () => settingText("agents.pi.binary") ?? "pi",
    docsUrl: "https://www.npmjs.com/package/@mariozechner/pi-coding-agent",
    knownNpmPackages: [
      "@mariozechner/pi-coding-agent",
      "@earendil-works/pi-coding-agent",
    ],
  },
  {
    id: "traex",
    label: "TraeX CLI",
    resolveBinary: () => settingText("agents.traex.binary") ?? "traex",
    docsUrl: null,
    knownNpmPackages: [],
  },
];

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    await access(
      candidate,
      process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

export async function resolveExecutablePath(
  binary: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const trimmed = binary.trim();
  if (!trimmed) return null;
  if (trimmed.includes(path.sep) || (path.sep !== "/" && trimmed.includes("/"))) {
    const resolved = path.resolve(trimmed);
    return (await isExecutableFile(resolved)) ? resolved : null;
  }
  const resolved = resolveExecutableFromPath(trimmed, env);
  if (resolved === trimmed) return null;
  return (await isExecutableFile(resolved)) ? resolved : null;
}

export async function detectCliPackageManager(
  binaryPath: string | null,
  knownNpmPackages: readonly string[],
): Promise<{
  packageManager: AgentCliPackageManager;
  upgradeCommand: string | null;
}> {
  if (!binaryPath) {
    return { packageManager: "unknown", upgradeCommand: null };
  }
  const resolved = await realpath(binaryPath).catch(() => binaryPath);
  const normalized = resolved.replace(/\\/g, "/");

  const cellarMatch = /\/(?:opt\/homebrew|usr\/local|home\/linuxbrew\/\.linuxbrew)\/Cellar\/([A-Za-z0-9@._+-]+)\//.exec(
    normalized,
  );
  if (cellarMatch?.[1]) {
    return {
      packageManager: "homebrew",
      upgradeCommand: `brew upgrade ${cellarMatch[1]}`,
    };
  }

  const caskMatch = /\/(?:opt\/homebrew|usr\/local)\/Caskroom\/([A-Za-z0-9@._+-]+)\//.exec(
    normalized,
  );
  if (caskMatch?.[1]) {
    return {
      packageManager: "homebrew",
      upgradeCommand: `brew upgrade --cask ${caskMatch[1]}`,
    };
  }

  for (const pkg of knownNpmPackages) {
    const escapedPkg = pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pnpmPattern = new RegExp(`pnpm[/-].*node_modules/${escapedPkg}/`, "i");
    if (pnpmPattern.test(normalized)) {
      return {
        packageManager: "pnpm",
        upgradeCommand: `pnpm add -g ${pkg}@latest`,
      };
    }
    const npmPattern = new RegExp(`/node_modules/${escapedPkg}/`, "i");
    if (npmPattern.test(normalized)) {
      return {
        packageManager: "npm",
        upgradeCommand: `npm install -g ${pkg}@latest`,
      };
    }
  }

  return { packageManager: "unknown", upgradeCommand: null };
}

export function probeCliVersion(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      binaryPath,
      ["--version"],
      {
        env,
        timeout: VERSION_PROBE_TIMEOUT_MS,
        maxBuffer: VERSION_PROBE_MAX_BUFFER,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          resolve(null);
          return;
        }
        const combined = `${stdout ?? ""}\n${stderr ?? ""}`.trim();
        const firstLine = combined.split(/\r?\n/, 1)[0]?.trim() ?? "";
        resolve(firstLine || null);
      },
    );
  });
}
