import type {
  AgentCapabilityName,
  AgentCapabilityReason,
  AgentCapabilityState,
} from "@runweave/shared/agent-capabilities";
import type {
  AgentCatalogModel,
  AgentCliPackageManager,
} from "@runweave/shared/agent-model-catalog";
import type {
  AgyAuthMode,
  AgyEffectiveAuthSource,
} from "@runweave/shared/agent-profiles";
import type {
  AgentProviderId,
  AgentProviderManifest,
} from "@runweave/shared/agent-providers";
import type { TerminalAgentModelOption } from "@runweave/shared/terminal/agent-settings";
import type { InboxLiveCheckResult } from "@runweave/shared/knowledge-inbox";
import type { RuntimeStatusItem } from "@runweave/shared/runtime-status";
import type { CliProbeRunner } from "./probe-runner";

export interface CliLaunchSpec {
  binary: string;
  resolvedPath: string | null;
  /** Sanitized process environment containing only allowlisted host keys and provider-owned overrides. */
  env: NodeJS.ProcessEnv;
  /** Fixed provider prefix arguments such as codex update-check suppression. */
  baseArgs: string[];
  configDirectory?: string | null;
}

export interface CliProbeContext {
  env: NodeJS.ProcessEnv;
  probeRunner: CliProbeRunner;
  homedir: string;
  forceProbe?: boolean;
}

export interface CliHealthProbeResult {
  provider: AgentProviderId;
  command: string;
  binaryPath: string | null;
  installed: boolean;
  version: string | null;
  availability: AgentCapabilityState;
  packageManager: AgentCliPackageManager;
  upgradeCommand: string | null;
}

export interface CliToolchainInspectionResult {
  id: string;
  label: string;
  check: InboxLiveCheckResult;
  runtimeItem: RuntimeStatusItem;
}

export interface CliRuntimeFacet {
  resolveLaunchSpec(
    env: NodeJS.ProcessEnv,
    options?: {
      mode: "probe" | "headless" | "interactive" | "rpc";
      mcpBearerToken?: string;
    },
  ): Promise<CliLaunchSpec>;
  /** Read-only version/auth check; never returns credentials or account identifiers. */
  probeHealth(ctx: CliProbeContext): Promise<CliHealthProbeResult>;
  /** Optional provider-specific toolchain diagnostic consumed by AgentToolchainService. */
  inspectToolchain?(ctx: CliProbeContext): Promise<CliToolchainInspectionResult[]>;
}

export interface ProviderCatalogProbeResult {
  version: string | null;
  binaryPath?: string | null;
  models: AgentCatalogModel[];
  warnings: string[];
  authMode?: AgyAuthMode | null;
  effectiveAuthSource?: AgyEffectiveAuthSource | null;
  providerMeta?: Record<string, string | null>;
}

export interface ModelCatalogFacet {
  probeCatalog(ctx: CliProbeContext): Promise<ProviderCatalogProbeResult>;
  /** Partition key affecting model catalog cache validity (e.g. agy effectiveAuthSource). */
  getCachePartitionKey?(env: NodeJS.ProcessEnv): string | null;
  /** Extra metadata projected onto AgentProviderCatalog DTOs. */
  getCatalogMetadata?(env: NodeJS.ProcessEnv): {
    authMode?: AgyAuthMode | null;
    effectiveAuthSource?: AgyEffectiveAuthSource | null;
    providerMeta?: Record<string, string | null>;
  };
}

export type HeadlessSandboxPolicy =
  | "read_only"
  | "workspace_write"
  | "auto_review"
  | "full_access";

export type NormalizedHeadlessEvent =
  | { kind: "thread_started"; threadId: string }
  | { kind: "message"; text: string; final?: boolean }
  | { kind: "reasoning"; text?: string }
  | { kind: "structured_submit"; payload?: unknown }
  | { kind: "tool_call"; toolName: string; readOnly?: boolean }
  | {
      kind: "usage";
      inputTokens?: number;
      outputTokens?: number;
      cachedInputTokens?: number;
    }
  | { kind: "error"; message: string };

export interface HeadlessCapabilities {
  supportsNativeSchema: boolean;
  supportsPromptSchema: boolean;
  supportsEffort: boolean;
  supportsMcp: boolean;
  supportsImages: boolean;
  supportsResume: boolean;
  supportsStreaming: boolean;
  supportedSandboxPolicies: readonly HeadlessSandboxPolicy[];
}

export interface HeadlessRunRequest {
  provider: AgentProviderId;
  prompt: string;
  workingDirectory: string;
  sandboxPolicy: HeadlessSandboxPolicy;
  model?: string;
  effort?: string;
  outputSchema?: {
    schemaPath?: string;
    jsonSchema?: Record<string, unknown>;
    mode: "native" | "prompt";
  };
  images?: readonly string[];
  mcp?: { url: string; bearerToken: string; serverName?: string };
  resumeThreadId?: string;
  extraEnv?: NodeJS.ProcessEnv;
  isolation?: {
    ephemeral?: boolean;
    ignoreUserConfig?: boolean;
    ignoreRules?: boolean;
    disableFeatures?: readonly string[];
    watchdog?: {
      cleanupGlobs: readonly string[];
      workDir?: string;
      keepOutputFiles?: readonly string[];
    };
  };
  limits: { maxWallTimeMs: number; maxOutputBytes: number };
  signal?: AbortSignal;
  callbacks?: {
    onSpawn?: (pid: number) => void | Promise<void>;
    onThread?: (threadId: string) => void | Promise<void>;
    onOutput?: (chunk: string) => void | Promise<boolean>;
    onEvent?: (event: NormalizedHeadlessEvent) => void;
  };
}

export interface HeadlessInvocationPlan {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdinText?: string;
  outputFile?: string;
  streamMode: "jsonl" | "json" | "text";
}

export interface HeadlessRawExecutionResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  threadId: string | null;
  outputFile?: string;
  maxOutputBytes?: number;
  events: NormalizedHeadlessEvent[];
  rawEvents: unknown[];
}

export interface HeadlessResumeContext {
  env: NodeJS.ProcessEnv;
  workingDirectory?: string;
  allowMissingThread?: boolean;
}

export interface HeadlessResumeCheckpoint {
  resumable: boolean;
  threadId: string;
  reason?: string;
}

export interface HeadlessExecutionFacet {
  readonly capabilities: HeadlessCapabilities;
  probeCapabilities?(ctx: CliProbeContext): Promise<{
    available: boolean;
    reason?: string;
    capabilities?: Partial<HeadlessCapabilities>;
  }>;
  buildInvocation(
    req: HeadlessRunRequest,
    spec: CliLaunchSpec,
    workDir: string,
  ): HeadlessInvocationPlan;
  parseStreamLine?(
    line: string,
  ): NormalizedHeadlessEvent | readonly NormalizedHeadlessEvent[] | null;
  extractFinalOutput(raw: HeadlessRawExecutionResult): Promise<unknown>;
  checkpointResume?(
    threadId: string,
    ctx: HeadlessResumeContext,
  ): Promise<HeadlessResumeCheckpoint>;
}

export interface ControlRpcClient {
  sendRequest(
    method: string,
    params?: unknown,
    timeoutMs?: number,
  ): Promise<unknown>;
  sendNotification?(method: string, params?: unknown): void;
  sendRawMessage?(payload: Record<string, unknown>): void;
  close?(graceMs?: number, killMs?: number): Promise<void>;
  shutdown(): void;
}

export interface SandboxedRpcOptions {
  cwd: string;
  binary?: string;
  env?: NodeJS.ProcessEnv;
  extraArgs?: string[];
  clientInfo?: { name: string; title: string; version: string };
  requestTimeoutMs?: number;
  maxOutputBytes?: number;
  onNotification?: (method: string, params: unknown) => void;
  onServerRequest?: (
    id: string | number,
    method: string,
    params: unknown,
    transport: ControlRpcClient,
  ) => void;
  onLost?: (error: Error) => void;
}

export interface ControlRpcFacet {
  getSingletonClient(): ControlRpcClient;
  shutdownSingletonIfActive?(): void;
  createSandboxedClient?(options: SandboxedRpcOptions): ControlRpcClient;
}

export interface TerminalModelSelection {
  model: string;
  reasoningEffort: string | null;
}

export interface TerminalAgentFacet {
  readonly kind: AgentProviderId;
  readonly commandNames: readonly string[];
  readonly controlledLaunchKind?: "codex_rpc_hooks" | "agy_file_hooks";
  buildModelArgs(selection: {
    model?: string | null;
    effort?: string | null;
  }): string[];
  resolveResumeTarget?(
    threadId: string,
    context?: { cwd?: string; resolveRootId?: (id: string) => string },
  ): Promise<string | null>;
  readScreenModel?(
    screen: string,
    models: readonly TerminalAgentModelOption[],
  ): TerminalModelSelection | null;
  readCurrentModel?(
    target: { threadId: string; cwd?: string },
    models: readonly TerminalAgentModelOption[],
  ): Promise<TerminalModelSelection | null>;
  readDefaultModel?(
    target: { cwd?: string },
    models: readonly TerminalAgentModelOption[],
  ): Promise<TerminalModelSelection | null>;
  supportsFork?: boolean;
  supportsLiveSettings?: boolean;
  supportsSideChat?: boolean;
}

export interface BackendAgentProvider {
  readonly id: AgentProviderId;
  readonly manifest: AgentProviderManifest;
  readonly declaredCapabilities: readonly AgentCapabilityName[];
  readonly supportsQuota?: boolean;
  readonly cliRuntime: CliRuntimeFacet;
  readonly modelCatalog?: ModelCatalogFacet;
  readonly headless?: HeadlessExecutionFacet;
  readonly controlRpc?: ControlRpcFacet;
  readonly terminal?: TerminalAgentFacet;
}

export function availableState(): AgentCapabilityState {
  return { status: "available", reason: null };
}

export function unavailableState(
  reason: AgentCapabilityReason,
): AgentCapabilityState {
  return { status: "unavailable", reason };
}
