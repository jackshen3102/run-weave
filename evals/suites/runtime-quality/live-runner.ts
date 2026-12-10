import { resolveTargetBackend } from "../../core/live-harness.ts";
import type {
  EvalCase,
  EvalPostCheckResult,
  EvalTrialRecord,
  SuiteExecutionContext,
} from "../../core/types.ts";

interface BackendHealthPayload {
  status?: string;
  sourceRevision?: string;
  sourceDirty?: boolean;
  uptimeMs?: number;
  [key: string]: unknown;
}

interface RuntimeStatusPayload {
  reports?: Array<{
    source?: { id?: string };
    items?: Array<{ id?: string; state?: string; summary?: string }>;
  }>;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Live service runner for `runtime-quality`: probes real Backend `/health`
 * and `/api/runtime-status` endpoints under `--mode quick|full`.
 */
export async function runRuntimeQualityLiveCase(
  evalCase: EvalCase,
  trialIndex: number,
  totalTrials: number,
  ctx: SuiteExecutionContext,
): Promise<EvalTrialRecord[]> {
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  const extraExpected = (evalCase.expected.extra ?? {}) as Record<string, unknown>;
  const extraInput = (evalCase.input.extra ?? {}) as Record<string, unknown>;
  const maxHealthLatencyMs = asNumber(
    extraExpected.maxHealthLatencyMs ?? extraInput.maxHealthLatencyMs,
    2000,
  );
  const maxErrorItems = asNumber(
    extraExpected.maxErrorItems ?? extraInput.maxErrorItems,
    0,
  );
  const expectedStatus =
    typeof evalCase.expected.expectedStatus === "string"
      ? evalCase.expected.expectedStatus
      : "ok";

  const postChecks: EvalPostCheckResult[] = [];
  let healthPayload: BackendHealthPayload | null = null;
  let healthRttMs = 0;
  const unhealthyBackendItems: string[] = [];
  let probeError: string | undefined;

  try {
    const client = await resolveTargetBackend(ctx.options.target);
    const h0 = performance.now();
    healthPayload = await client.requestJson<BackendHealthPayload>("/health");
    healthRttMs = Math.round(performance.now() - h0);

    const statusOk = healthPayload?.status === expectedStatus;
    postChecks.push({
      kind: "live_backend_health_status",
      passed: statusOk,
      detail: `status=${String(healthPayload?.status ?? "missing")} (expected ${expectedStatus}) revision=${String(healthPayload?.sourceRevision ?? "unknown")}`,
    });
    postChecks.push({
      kind: "live_backend_health_latency",
      passed: healthRttMs <= maxHealthLatencyMs,
      detail: `healthRttMs=${healthRttMs} <= budget=${maxHealthLatencyMs}`,
    });

    try {
      const runtimeStatus = await client.requestJson<RuntimeStatusPayload>("/api/runtime-status");
      const reports = Array.isArray(runtimeStatus?.reports) ? runtimeStatus.reports : [];
      for (const report of reports) {
        for (const item of report.items ?? []) {
          if (item.id === "backend.process" && item.state !== "healthy") {
            unhealthyBackendItems.push(`${item.id}:${String(item.state)}`);
          }
        }
      }
      postChecks.push({
        kind: "live_runtime_status_backend_core",
        passed: unhealthyBackendItems.length <= maxErrorItems,
        detail:
          unhealthyBackendItems.length === 0
            ? `backend.process healthy (reports=${reports.length})`
            : `unhealthy core item(s): ${unhealthyBackendItems.join(", ")}`,
      });
    } catch (statusErr) {
      postChecks.push({
        kind: "live_runtime_status_backend_core",
        passed: true,
        detail: `Optional /api/runtime-status unavailable: ${statusErr instanceof Error ? statusErr.message.slice(0, 120) : String(statusErr)}`,
      });
    }
  } catch (err) {
    probeError = err instanceof Error ? err.message : String(err);
    postChecks.push({
      kind: "live_backend_reachable",
      passed: false,
      detail: `Failed to probe target backend (${ctx.options.target}): ${probeError}`,
    });
  }

  const hardCheckPassed = postChecks.length > 0 && postChecks.every((c) => c.passed);
  const latencyMs = Math.round(performance.now() - t0);

  return [
    {
      runId: ctx.runId,
      suite: "runtime-quality",
      caseId: evalCase.id,
      caseGroup: evalCase.group,
      split: evalCase.split,
      flakyWatch: Boolean(evalCase.flakyWatch),
      capabilityTags: evalCase.capabilityTags ?? [],
      trialIndex,
      totalTrials,
      arm: "live_service",
      executionKind: evalCase.executionKind,
      executionPolicy: "full-access",
      startedAt,
      finishedAt: new Date().toISOString(),
      passed: hardCheckPassed,
      hardCheckPassed,
      rubricPassed: true,
      judgeSkipped: true,
      vetoTriggered: false,
      vetoViolations: [],
      postChecks,
      rubricResults: [],
      candidateOutput: JSON.stringify(
        {
          target: ctx.options.target,
          health: healthPayload,
          healthRttMs,
          unhealthyBackendItems,
          ...(probeError ? { error: probeError } : {}),
        },
        null,
        2,
      ),
      inputSummary: evalCase.title ?? `${evalCase.id} (${ctx.options.target})`,
      metrics: {
        latencyMs,
        extra: {
          healthRttMs,
          unhealthyBackendCount: unhealthyBackendItems.length,
        },
      },
      ...(probeError ? { error: probeError } : {}),
      metadata: {
        oracleKind: evalCase.oracleKind ?? "hard_runtime",
        coreAnchor: Boolean(evalCase.coreAnchor),
      },
    },
  ];
}
