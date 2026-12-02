export type {
  HeadlessCapabilities,
  HeadlessExecutionFacet,
  HeadlessInvocationPlan,
  HeadlessRawExecutionResult,
  HeadlessResumeCheckpoint,
  HeadlessResumeContext,
  HeadlessRunRequest,
  HeadlessSandboxPolicy,
  NormalizedHeadlessEvent,
} from "../types";
export {
  ProviderOutputError,
  ProviderProcessError,
  readProviderOutput,
} from "../../evolution/providers/output";
import type { AgentProviderId } from "@runweave/shared/agent-providers";
import type { NormalizedHeadlessEvent } from "../types";

export interface HeadlessUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface HeadlessRunResult {
  provider: AgentProviderId;
  durationMs: number;
  threadId: string | null;
  output: unknown;
  events: NormalizedHeadlessEvent[];
  usage: HeadlessUsage | null;
  rawEvents: unknown[];
}
