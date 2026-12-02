import path from "node:path";
import { prependPathEntry } from "../agent-providers/probe-runner";
import { resolveCodexBinarySync } from "../agent-providers/providers/codex/cli-runtime";
import {
  codexControlRpcFacet,
  getCodexSingletonRpcClient,
} from "../agent-providers/providers/codex/control-rpc";
import { resolveTraexBinarySync } from "../agent-providers/providers/traex/cli-runtime";
import {
  getTraexSingletonRpcClient,
  traexControlRpcFacet,
} from "../agent-providers/providers/traex/control-rpc";
import type { ControlRpcClient } from "../agent-providers/types";

const CODEX_SKIP_UPDATE_ON_STARTUP_ARGS = [
  "-c",
  "check_for_update_on_startup=false",
] as const;

export class CodexAppServerClient implements ControlRpcClient {
  private readonly client: ControlRpcClient;

  constructor(provider: "codex" | "traex" = "codex") {
    this.client =
      provider === "traex"
        ? traexControlRpcFacet.getSingletonClient()
        : codexControlRpcFacet.getSingletonClient();
  }

  sendRequest(method: string, params?: unknown): Promise<unknown> {
    return this.client.sendRequest(method, params);
  }

  shutdown(): void {
    this.client.shutdown();
  }
}

export const codexAppServerClient: ControlRpcClient =
  getCodexSingletonRpcClient();
export const traexAppServerClient: ControlRpcClient =
  getTraexSingletonRpcClient();

export interface CodexLaunchPlan {
  command: string;
  args: string[];
  description: string;
}

export function resolveCodexLaunchPlan(
  env: NodeJS.ProcessEnv,
  provider: "codex" | "traex",
): CodexLaunchPlan {
  const args =
    provider === "codex"
      ? [...CODEX_SKIP_UPDATE_ON_STARTUP_ARGS, "app-server"]
      : ["app-server"];
  const { binary, resolvedPath } =
    provider === "codex"
      ? resolveCodexBinarySync(env)
      : resolveTraexBinarySync(env);
  const command = resolvedPath ?? binary;
  return {
    command,
    args,
    description: command,
  };
}

export function buildCodexProcessEnv(
  env: NodeJS.ProcessEnv,
  launchPlan: CodexLaunchPlan,
): NodeJS.ProcessEnv {
  return prependPathEntry({ ...env }, path.dirname(launchPlan.command));
}
