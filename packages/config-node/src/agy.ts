import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AgyAuthMode,
  AgyEffectiveAuthSource,
} from "@runweave/shared/agent-profiles";
import { configuration, settingText } from "./runtime";
import { ConfigurationError } from "./errors";

function isAgyAuthMode(value: string): value is AgyAuthMode {
  return value === "inherit" || value === "keychain" || value === "ssh-token";
}

function hasSshSessionVariables(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.SSH_CONNECTION?.trim() ||
      env.SSH_CLIENT?.trim() ||
      env.SSH_TTY?.trim(),
  );
}

export function resolveAgyAuthMode(): AgyAuthMode {
  configuration().requireDomain("agents.agy");
  const raw = settingText("agents.agy.authMode")?.trim();
  if (!raw) return "inherit";
  if (!isAgyAuthMode(raw)) {
    throw new ConfigurationError("CONFIG_FIELD_ENUM_INVALID", [
      "agents.agy.authMode",
    ]);
  }
  return raw;
}

export function resolveAgyAuthEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): {
  authMode: AgyAuthMode;
  effectiveAuthSource: AgyEffectiveAuthSource;
  env: NodeJS.ProcessEnv;
} {
  const authMode = resolveAgyAuthMode();
  const next: NodeJS.ProcessEnv = { ...env };
  const hasSsh = hasSshSessionVariables(env);
  if (authMode === "keychain") {
    delete next.SSH_CONNECTION;
    delete next.SSH_CLIENT;
    delete next.SSH_TTY;
    return { authMode, effectiveAuthSource: "keychain", env: next };
  }
  if (authMode === "ssh-token") {
    if (!hasSsh) {
      next.SSH_CONNECTION = "runweave";
    }
    return { authMode, effectiveAuthSource: "ssh-token", env: next };
  }
  return {
    authMode,
    effectiveAuthSource: hasSsh ? "ssh-token" : "keychain",
    env: next,
  };
}

export function buildAgyProcessEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return resolveAgyAuthEnvironment(env).env;
}

/** Native tool-owned references, never Runweave storage or a copy of credentials. */
export function resolveAgyConfiguration(env: NodeJS.ProcessEnv = process.env): {
  binary: string;
  configDirectory: string;
  brainDirectory: string;
  globalCustomizationsDirectory: string;
  authMode: AgyAuthMode;
  effectiveAuthSource: AgyEffectiveAuthSource;
} {
  const { authMode, effectiveAuthSource } = resolveAgyAuthEnvironment(env);
  const binary =
    settingText("agents.agy.binary") ??
    (env.RUNWEAVE_AGY_BIN?.trim() || undefined) ??
    (env.AGY_BIN?.trim() || undefined) ??
    "agy";
  const configDirectory =
    settingText("agents.agy.configDirectory") ??
    (env.RUNWEAVE_AGY_CONFIG_DIR?.trim() || undefined) ??
    (env.AGY_CONFIG_DIR?.trim() || undefined) ??
    path.join(os.userInfo().homedir, ".gemini", "antigravity-cli");
  if (
    !path.isAbsolute(configDirectory) ||
    [...configDirectory].some(
      (character) =>
        character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    )
  ) {
    throw new ConfigurationError("CONFIG_FIELD_VALUE_INVALID", [
      "agents.agy.configDirectory",
    ]);
  }
  return {
    binary,
    configDirectory,
    brainDirectory: path.join(configDirectory, "brain"),
    globalCustomizationsDirectory: path.join(
      path.dirname(configDirectory),
      "config",
    ),
    authMode,
    effectiveAuthSource,
  };
}

export type AgyQueuedMessagesMode = "queue" | "send-immediately";

export async function readAgyQueuedMessagesMode(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgyQueuedMessagesMode> {
  try {
    const { configDirectory } = resolveAgyConfiguration(env);
    const parsed = JSON.parse(
      await readFile(path.join(configDirectory, "settings.json"), "utf8"),
    ) as { queuedMessages?: unknown };
    return parsed.queuedMessages === "send-immediately"
      ? "send-immediately"
      : "queue";
  } catch {
    return "queue";
  }
}
