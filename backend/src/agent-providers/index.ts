import { agyProvider } from "./providers/agy";
import { claudeProvider } from "./providers/claude";
import { codexProvider } from "./providers/codex";
import { piProvider } from "./providers/pi";
import { traexProvider } from "./providers/traex";
import {
  AgentProviderRegistry,
  type AgentProviderRegistryOptions,
} from "./registry";
import type { BackendAgentProvider } from "./types";

export const DEFAULT_BACKEND_AGENT_PROVIDERS: readonly BackendAgentProvider[] = [
  codexProvider,
  agyProvider,
  traexProvider,
  claudeProvider,
  piProvider,
];

export function createDefaultAgentProviderRegistry(
  env: NodeJS.ProcessEnv = process.env,
  options?: AgentProviderRegistryOptions,
): AgentProviderRegistry {
  return new AgentProviderRegistry(
    DEFAULT_BACKEND_AGENT_PROVIDERS,
    env,
    options,
  );
}

export {
  AgentProviderRegistry,
  type AgentProviderRegistryOptions,
} from "./registry";
export { HeadlessExecutionService } from "./headless/service";
export {
  HeadlessProviderSelector,
  type HeadlessProviderSelection,
  type HeadlessProviderSelectionRequest,
} from "./headless/selector";
export type { HeadlessRunResult, HeadlessUsage } from "./headless/types";
export {
  JsonRpcError,
  JsonRpcStdioTransport,
  type JsonRpcStdioLaunchConfig,
  type JsonRpcStdioTransportOptions,
} from "./rpc/json-rpc-stdio";
export {
  BASE_CLI_ENV_ALLOWLIST,
  CliProbeRunner,
  appendPathEntry,
  buildSanitizedCliEnv,
  detectCliPackageManager,
  isExecutableFile,
  parseNumericVersion,
  prependPathEntry,
  resolveExecutablePath,
  resolveWindowsCodexBinary,
  type CliProbeRunOptions,
  type CliProbeRunResult,
} from "./probe-runner";
export { agyModelReplies } from "./providers/agy/terminal";
export {
  availableState,
  unavailableState,
  type BackendAgentProvider,
  type CliHealthProbeResult,
  type CliLaunchSpec,
  type CliProbeContext,
  type CliRuntimeFacet,
  type CliToolchainInspectionResult,
  type ControlRpcClient,
  type ControlRpcFacet,
  type HeadlessCapabilities,
  type HeadlessExecutionFacet,
  type HeadlessInvocationPlan,
  type HeadlessRawExecutionResult,
  type HeadlessResumeCheckpoint,
  type HeadlessResumeContext,
  type HeadlessRunRequest,
  type HeadlessSandboxPolicy,
  type ModelCatalogFacet,
  type NormalizedHeadlessEvent,
  type ProviderCatalogProbeResult,
  type SandboxedRpcOptions,
  type TerminalAgentFacet,
  type TerminalModelSelection,
} from "./types";
