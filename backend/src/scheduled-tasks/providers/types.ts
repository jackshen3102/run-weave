import type {
  ScheduledContinuationPolicy,
  ScheduledExecutionLease,
  ScheduledRun,
  ScheduledTaskProvider,
  ScheduledTaskOutcome,
  ScheduledRecovery,
  ScheduledTaskSource,
  ScheduledTerminalBinding,
} from "@runweave/shared/scheduled-tasks";

export class DetachedOnShutdownError extends Error {
  constructor() {
    super("provider_detached_for_shutdown");
    this.name = "DetachedOnShutdownError";
  }
}

export function isDetachedOnShutdownError(error: unknown): boolean {
  return error instanceof DetachedOnShutdownError;
}

export interface ScheduledProviderRequest {
  runId: string;
  attemptId?: string;
  source?: ScheduledTaskSource;
  name?: string;
  projectId?: string;
  prompt: string;
  verificationPrompt?: string;
  workingDirectory: string;
  model?: string;
  effort?: string;
  continuationPolicy?: ScheduledContinuationPolicy;
  resumeThreadId?: string;
  maxOutputBytes: number;
  maxWallTimeMs: number;
  initialOutputBytes?: number;
  initialOutputText?: string;
  signal: AbortSignal;
  shutdownSignal?: AbortSignal;
  onOutput: (text: string) => Promise<boolean>;
  onSpawn: (pid: number) => Promise<void>;
  onThread: (threadId: string) => Promise<void>;
  onLease?: (lease: ScheduledExecutionLease) => Promise<void>;
  onTerminalRetained?: (binding: ScheduledTerminalBinding) => Promise<void>;
}

export interface ScheduledProviderResult {
  provider: ScheduledTaskProvider;
  threadId: string;
  summary: string;
  outcome: ScheduledTaskOutcome;
  reason: string;
  recovery?: ScheduledRecovery | null;
  artifacts?: ScheduledRun["artifacts"];
}

export interface ScheduledProviderAdapter {
  provider: ScheduledTaskProvider;
  run(request: ScheduledProviderRequest): Promise<ScheduledProviderResult>;
  reattach?(
    request: ScheduledProviderRequest,
    lease: ScheduledExecutionLease,
  ): Promise<ScheduledProviderResult>;
  reconcileStopped?(
    run: ScheduledRun,
    options?: { forceStop?: boolean },
  ): Promise<"stopped" | "taken_over" | "still_running">;
}
