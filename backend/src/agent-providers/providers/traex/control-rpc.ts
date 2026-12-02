import path from "node:path";
import { buildSanitizedCliEnv, prependPathEntry } from "../../probe-runner";
import {
  JsonRpcStdioTransport,
  type JsonRpcStdioLaunchConfig,
} from "../../rpc/json-rpc-stdio";
import type { ControlRpcFacet } from "../../types";
import { resolveTraexBinarySync } from "./cli-runtime";

const TRAEX_RPC_ENV_KEYS = ["TRAE_HOME", "TRAEX_BIN", "RUNWEAVE_TRAE_BIN"] as const;

function resolveTraexSingletonLaunch(
  sourceEnv: NodeJS.ProcessEnv,
): JsonRpcStdioLaunchConfig {
  const { binary, resolvedPath } = resolveTraexBinarySync(sourceEnv);
  const command = resolvedPath ?? binary;
  const env = prependPathEntry(
    buildSanitizedCliEnv(sourceEnv, TRAEX_RPC_ENV_KEYS),
    path.dirname(command),
  );
  return {
    command,
    args: ["app-server"],
    env,
    description: command,
  };
}

let singletonClient: JsonRpcStdioTransport | null = null;

export function getTraexSingletonRpcClient(): JsonRpcStdioTransport {
  if (!singletonClient) {
    singletonClient = new JsonRpcStdioTransport({
      label: "traex-app-server",
      resolveLaunch: () => resolveTraexSingletonLaunch(process.env),
      clientInfo: {
        name: "runweave_voice_probe",
        title: "Runweave Voice Probe",
        version: "0.1.0",
      },
    });
  }
  return singletonClient;
}

export function shutdownTraexSingletonRpcClientIfActive(): void {
  singletonClient?.shutdown();
}

export const traexControlRpcFacet: ControlRpcFacet = {
  getSingletonClient: getTraexSingletonRpcClient,
  shutdownSingletonIfActive: shutdownTraexSingletonRpcClientIfActive,
};
