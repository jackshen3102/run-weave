import path from "node:path";
import { buildSanitizedCliEnv, prependPathEntry } from "../../probe-runner";
import {
  JsonRpcStdioTransport,
  type JsonRpcStdioLaunchConfig,
} from "../../rpc/json-rpc-stdio";
import type { ControlRpcFacet, SandboxedRpcOptions } from "../../types";
import { resolveCodexBinarySync } from "./cli-runtime";

const CODEX_SKIP_UPDATE_ON_STARTUP_ARGS = [
  "-c",
  "check_for_update_on_startup=false",
];
const CODEX_RPC_ENV_KEYS = ["CODEX_HOME"] as const;

function resolveCodexSingletonLaunch(
  sourceEnv: NodeJS.ProcessEnv,
): JsonRpcStdioLaunchConfig {
  const { binary, resolvedPath } = resolveCodexBinarySync(sourceEnv);
  const command = resolvedPath ?? binary;
  const env = prependPathEntry(
    buildSanitizedCliEnv(sourceEnv, CODEX_RPC_ENV_KEYS),
    path.dirname(command),
  );
  return {
    command,
    args: [...CODEX_SKIP_UPDATE_ON_STARTUP_ARGS, "app-server"],
    env,
    description: command,
  };
}

let singletonClient: JsonRpcStdioTransport | null = null;

export function getCodexSingletonRpcClient(): JsonRpcStdioTransport {
  if (!singletonClient) {
    singletonClient = new JsonRpcStdioTransport({
      label: "codex-app-server",
      resolveLaunch: () => resolveCodexSingletonLaunch(process.env),
      clientInfo: {
        name: "runweave_voice_probe",
        title: "Runweave Voice Probe",
        version: "0.1.0",
      },
    });
  }
  return singletonClient;
}

export function createCodexSandboxedRpcClient(
  options: SandboxedRpcOptions,
): JsonRpcStdioTransport {
  const sourceEnv = options.env
    ? options.env
    : buildSanitizedCliEnv(process.env, CODEX_RPC_ENV_KEYS);
  const resolved = options.binary
    ? { binary: options.binary, resolvedPath: null }
    : resolveCodexBinarySync(sourceEnv);
  const command = resolved.resolvedPath ?? resolved.binary;
  const transport = new JsonRpcStdioTransport({
    label: "codex-side-chat",
    autoInitialize: false,
    numericRequestIds: true,
    discardStderr: true,
    requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
    maxOutputBytes: options.maxOutputBytes,
    clientInfo: options.clientInfo ?? {
      name: "runweave_side_chat",
      version: "0.1.0",
    },
    onNotification: options.onNotification,
    onServerRequest: options.onServerRequest
      ? (id, method, params) =>
          options.onServerRequest!(id, method, params, transport)
      : undefined,
    onLost: options.onLost,
    resolveLaunch: () => ({
      command,
      args: [...(options.extraArgs ?? []), "app-server", "--stdio"],
      cwd: options.cwd,
      env: prependPathEntry(sourceEnv, path.dirname(command)),
      description: command,
    }),
  });
  return transport;
}

export function shutdownCodexSingletonRpcClientIfActive(): void {
  singletonClient?.shutdown();
}

export const codexControlRpcFacet: ControlRpcFacet = {
  getSingletonClient: getCodexSingletonRpcClient,
  shutdownSingletonIfActive: shutdownCodexSingletonRpcClientIfActive,
  createSandboxedClient: createCodexSandboxedRpcClient,
};
