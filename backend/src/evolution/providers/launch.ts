import { resolveWindowsCodexBinary } from "../../agent-providers/probe-runner";
import type { EvolutionProviderName } from "./types";

/** Resolve npm's Windows Codex shim without a shell or an extra wrapper process. */
export function resolveProviderBinary(
  provider: EvolutionProviderName,
  binary: string,
  env: NodeJS.ProcessEnv,
): string {
  if (provider !== "codex") return binary;
  return resolveWindowsCodexBinary(binary, env);
}
