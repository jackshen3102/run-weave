import type {
  RuntimeStatusTriageIncident,
  RuntimeStatusTriagePolicySnapshot,
  RuntimeStatusTriageReadiness,
} from "@runweave/shared/runtime-status-triage";
import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
import type { StartRuntimeStatusTriageRunInput } from "../scheduled-tasks/triage-run";

export interface StoredTriageIncident extends RuntimeStatusTriageIncident {
  healthySince: number | null;
  dismissed: boolean;
  lastResolvedAt: number | null;
  recoveredDuringTriage: boolean;
  lastRunFinishedAt: number | null;
  /** True when the incident was attached to a coalesced run owned by another primary incident. */
  coalescedWithIncidentId: string | null;
}

export interface StoredManualTriggerReceipt {
  incidentId: string;
  runId: string;
  createdAt: number;
}

export interface StoredTriageState {
  schemaVersion: 1;
  revision: number;
  incidents: Record<string, StoredTriageIncident>;
  recentRunTimestamps: number[];
  manualTriggers: Record<string, StoredManualTriggerReceipt>;
}

export interface TriageRunDispatcher {
  startTriageRun(input: StartRuntimeStatusTriageRunInput): Promise<ScheduledRun>;
  getRun(runId: string): Promise<ScheduledRun | null>;
  getCapabilities(): {
    enabled: boolean;
    codexAvailable: boolean;
    supportsFullAccess: boolean;
    reason?: string;
  };
}

export interface RuntimeStatusTriagePolicyEvaluation {
  policy: RuntimeStatusTriagePolicySnapshot;
  readiness: RuntimeStatusTriageReadiness;
  readinessMessage: string | null;
}

export interface RuntimeStatusTriageOptions {
  pollIntervalMs?: number;
  startupWarmupMs?: number;
  recoveryStableMs?: number;
  postResolveDebounceMs?: number;
  clockJumpResetMs?: number;
  now?: () => number;
  policyOverride?: () => Partial<RuntimeStatusTriagePolicySnapshot>;
}

export class RuntimeStatusTriageError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "RuntimeStatusTriageError";
  }
}
