import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  emptyConfiguration,
  initializeConfiguration,
} from "../../../packages/config-node/src/index.ts";
import type {
  RuntimeStatusItem,
  RuntimeStatusReport,
} from "@runweave/shared/runtime-status";
import type { RuntimeStatusTriagePolicySnapshot } from "@runweave/shared/runtime-status-triage";
import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
import { RuntimeStatusRegistry } from "../../../backend/src/runtime-status/registry";
import { RuntimeStatusTriageService } from "../../../backend/src/runtime-status-triage/service";
import { RuntimeStatusTriageStore } from "../../../backend/src/runtime-status-triage/store";
import {
  RuntimeStatusTriageError,
  type TriageRunDispatcher,
} from "../../../backend/src/runtime-status-triage/types";

function makeItem(
  overrides: Partial<RuntimeStatusItem> & Pick<RuntimeStatusItem, "id" | "label" | "state">,
): RuntimeStatusItem {
  return {
    capabilityId: "app-server",
    summary: `${overrides.label}: ${overrides.state}`,
    observedAt: Date.now(),
    dependsOn: [],
    recovery: null,
    facts: [],
    navigation: null,
    ...overrides,
  };
}

function makeReport(
  sourceId: string,
  items: RuntimeStatusItem[],
  now: number,
): RuntimeStatusReport {
  return {
    protocolVersion: 1,
    target: { kind: "node", nodeId: "test-node" },
    source: {
      id: sourceId,
      runtime: "app-server",
      instanceId: `${sourceId}:inst`,
      capabilityId: items[0]?.capabilityId ?? "app-server",
    },
    observedAt: now,
    validForMs: 60_000,
    items,
  };
}

class FakeDispatcher implements TriageRunDispatcher {
  readonly started: Array<{ id: string; input: Parameters<TriageRunDispatcher["startTriageRun"]>[0] }> = [];
  readonly runs = new Map<string, ScheduledRun>();
  capabilities = {
    enabled: true,
    codexAvailable: true,
    reason: undefined as string | undefined,
  };

  getCapabilities() {
    return this.capabilities;
  }

  async getRun(runId: string): Promise<ScheduledRun | null> {
    return this.runs.get(runId) ?? null;
  }

  async startTriageRun(
    input: Parameters<TriageRunDispatcher["startTriageRun"]>[0],
  ): Promise<ScheduledRun> {
    const id = `run-${this.started.length + 1}`;
    const run: ScheduledRun = {
      id,
      taskId: `task-${id}`,
      taskRevision: 1,
      snapshot: {
        name: input.name,
        provider: "codex",
        prompt: input.prompt,
        model: input.model,
        executionPolicy: input.executionPolicy,
        schedule: { kind: "once", timezone: "UTC", runAt: new Date().toISOString() },
        misfirePolicy: { mode: "skip" },
        origin: input.origin,
      },
      trigger: "manual",
      scheduledFor: new Date().toISOString(),
      dispatch: null,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      summary: null,
      error: null,
      artifacts: [],
      outputCursor: "0",
      executionContext: { kind: "task-workspace", cwd: `/tmp/workspaces/${id}` },
      threadRef: null,
      recoverable: false,
      terminalBinding: null,
    };
    this.started.push({ id, input });
    this.runs.set(id, run);
    return run;
  }

  finishRun(
    runId: string,
    patch: Partial<ScheduledRun>,
  ): void {
    const existing = this.runs.get(runId);
    assert.ok(existing, `missing run ${runId}`);
    this.runs.set(runId, {
      ...existing,
      finishedAt: new Date().toISOString(),
      ...patch,
    });
  }
}

async function main(): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rw-triage-verify-"));
  let clock = 1_700_000_000_000;
  let policy: Partial<RuntimeStatusTriagePolicySnapshot> = {
    enabled: false,
    mode: "safe-remediate",
    includeWarnings: false,
    gracePeriodSeconds: 600,
    cooldownMinutes: 30,
    maxAttemptsPerEpisode: 2,
    maxRunsPer24Hours: 2,
    model: null,
    effort: null,
    ignoredItemIds: [],
  };

  try {
    const configRoot = path.join(dir, "config");
    await mkdir(configRoot, { recursive: true, mode: 0o700 });
    const configContext = {
      kind: "dev" as const,
      instanceId: "triage-verify",
      configRoot,
    };
    await writeFile(
      path.join(configRoot, "settings.yaml"),
      JSON.stringify(emptyConfiguration(configContext)),
      { mode: 0o600 },
    );
    initializeConfiguration(configContext);

    const registry = new RuntimeStatusRegistry("test-node");
    let currentReports: RuntimeStatusReport[] = [];
    registry.registerProvider("test-source", () => currentReports[0]!);

    const store = await RuntimeStatusTriageStore.create(dir, () => clock);
    const dispatcher = new FakeDispatcher();
    const service = new RuntimeStatusTriageService(registry, store, dispatcher, {
      pollIntervalMs: 60_000,
      startupWarmupMs: 60_000,
      recoveryStableMs: 60_000,
      postResolveDebounceMs: 300_000,
      clockJumpResetMs: 3_600_000,
      now: () => clock,
      policyOverride: () => policy,
    });

    // 1. Disabled & model_required readiness (RSAT-001)
    currentReports = [
      makeReport(
        "app-server",
        [makeItem({ id: "app-server.process", label: "App Server", state: "unhealthy" })],
        clock,
      ),
    ];
    service.start();
    await service.tick();
    assert.equal(service.getSnapshot().readiness, "disabled");
    assert.equal(service.getSnapshot().incidents.length, 0);

    clock += 65_000; // pass warmup
    policy = { ...policy, enabled: true, model: null };
    await service.tick();
    assert.equal(service.getSnapshot().readiness, "model_required");
    assert.equal(dispatcher.started.length, 0);

    // 2. Provider unavailable vs ready (always safe-remediate / full-access)
    policy = { ...policy, model: "gpt-5.4", mode: "safe-remediate" };
    dispatcher.capabilities.codexAvailable = false;
    assert.equal(service.getSnapshot().readiness, "provider_unavailable");
    dispatcher.capabilities.codexAvailable = true;
    assert.equal(service.getSnapshot().readiness, "ready");

    // 3. Grace period self-heal + flapping guard (RSAT-002)
    await service.tick();
    const firstSnap = service.getSnapshot();
    assert.equal(firstSnap.incidents.length, 1);
    const firstStart = firstSnap.incidents[0]!.firstUnhealthyAt;

    // Brief 10s recovery (< 60s) must NOT reset firstUnhealthyAt
    clock += 300_000;
    currentReports = [
      makeReport(
        "app-server",
        [makeItem({ id: "app-server.process", label: "App Server", state: "healthy" })],
        clock,
      ),
    ];
    await service.tick();
    clock += 10_000;
    currentReports = [
      makeReport(
        "app-server",
        [makeItem({ id: "app-server.process", label: "App Server", state: "unhealthy" })],
        clock,
      ),
    ];
    await service.tick();
    assert.equal(service.getSnapshot().incidents[0]!.firstUnhealthyAt, firstStart);
    assert.equal(dispatcher.started.length, 0);

    // Stable 65s recovery BEFORE grace deadline clears incident without dispatch
    currentReports = [
      makeReport(
        "app-server",
        [makeItem({ id: "app-server.process", label: "App Server", state: "healthy" })],
        clock,
      ),
    ];
    await service.tick();
    clock += 65_000;
    await service.tick();
    assert.equal(service.getSnapshot().incidents.length, 0);
    assert.equal(dispatcher.started.length, 0);

    // 4. Downstream blocked skipped + same-source coalescing (RSAT-003)
    clock += 10_000;
    currentReports = [
      makeReport(
        "app-server",
        [
          makeItem({ id: "app-server.root1", label: "Root 1", state: "unhealthy" }),
          makeItem({ id: "app-server.root2", label: "Root 2", state: "unhealthy" }),
          makeItem({
            id: "app-server.child",
            label: "Child Blocked",
            state: "blocked",
            dependsOn: ["app-server.root1"],
          }),
        ],
        clock,
      ),
    ];
    await service.tick();
    assert.equal(service.getSnapshot().incidents.length, 2);
    assert.ok(
      !service.getSnapshot().incidents.some((i) => i.itemId === "app-server.child"),
    );

    clock += 605_000;
    await service.tick();
    assert.equal(dispatcher.started.length, 1, "same-source peers should coalesce into 1 run");
    assert.equal(dispatcher.started[0]!.input.executionPolicy, "full-access");
    const coalescedSnap = service.getSnapshot();
    assert.equal(coalescedSnap.quota.activeTriageCount, 1);
    assert.ok(coalescedSnap.incidents.every((i) => i.activeRunId === "run-1"));

    // 5. Blocked needs-input pauses retries; user continue resumes triaging (RSAT-005)
    dispatcher.finishRun("run-1", {
      status: "failed",
      outcome: "blocked",
      summary: "需要用户确认是否轮换密钥",
      continuation: {
        count: 0,
        maxAttempts: 3,
        delaysMs: [60_000, 300_000, 900_000],
        windowMs: 3_600_000,
        recovery: {
          action: "needs-input",
          category: "permission",
          evidence: "401 Unauthorized",
          nextStep: "更新凭据后重启",
          notBefore: null,
          confirmation: "允许更新并重启服务？",
        },
      },
    });
    clock += 15_000;
    await service.tick();
    const awaiting = service.getSnapshot();
    assert.equal(awaiting.incidents[0]!.state, "awaiting_confirmation");
    assert.equal(awaiting.incidents[0]!.confirmation, "允许更新并重启服务？");

    // Advance time — must NOT auto-dispatch while awaiting confirmation
    clock += 3_600_000;
    await service.tick();
    assert.equal(dispatcher.started.length, 1);

    // User replies -> run returns to running -> incident returns to triaging
    dispatcher.finishRun("run-1", { status: "running", finishedAt: null });
    clock += 15_000;
    await service.tick();
    assert.equal(service.getSnapshot().incidents[0]!.state, "triaging");

    // 6. Auto-remediation succeeds & stabilizes -> resolved (RSAT-004)
    currentReports = [
      makeReport(
        "app-server",
        [
          makeItem({ id: "app-server.root1", label: "Root 1", state: "healthy" }),
          makeItem({ id: "app-server.root2", label: "Root 2", state: "healthy" }),
        ],
        clock,
      ),
    ];
    await service.tick();
    clock += 65_000;
    dispatcher.finishRun("run-1", {
      status: "completed",
      outcome: "succeeded",
      summary: "已自动重启并复验 healthy",
    });
    await service.tick();
    assert.ok(service.getSnapshot().incidents.every((i) => i.state === "resolved"));

    // 7. Cooldown, escalation, and 24h quota limit (RSAT-006)
    clock += 400_000;
    currentReports = [
      makeReport(
        "feishu-bridge",
        [makeItem({ id: "feishu.broken", capabilityId: "app-server", label: "Persistent Error", state: "unhealthy" })],
        clock,
      ),
    ];
    await service.tick();
    clock += 605_000;
    await service.tick(); // run-2 dispatched (uses 2/2 24h quota!)
    assert.equal(dispatcher.started.length, 2);
    dispatcher.finishRun("run-2", {
      status: "failed",
      outcome: "failed",
      summary: "仍未恢复",
    });
    clock += 15_000;
    await service.tick();
    const cooled = service
      .getSnapshot()
      .incidents.find((i) => i.itemId === "feishu.broken")!;
    assert.equal(cooled.state, "cooldown");
    assert.equal(cooled.attempts, 1);

    // Snooze + CAS conflict + unsnooze
    await assert.rejects(
      () => service.snoozeIncident(cooled.id, "1h", service.getSnapshot().revision - 1),
      (err: unknown) => err instanceof RuntimeStatusTriageError && err.code === "revision_conflict",
    );
    const snoozedSnap = await service.snoozeIncident(
      cooled.id,
      "1h",
      service.getSnapshot().revision,
    );
    assert.equal(
      snoozedSnap.incidents.find((i) => i.id === cooled.id)!.state,
      "snoozed",
    );
    // Steady 15s observation ticks on an unchanged anomaly must NOT bump revision
    clock += 15_000;
    await service.tick();
    assert.equal(
      service.getSnapshot().revision,
      snoozedSnap.revision,
      "steady observation tick must not churn revision",
    );
    await service.unsnoozeIncident(cooled.id, snoozedSnap.revision);

    // Advance past cooldown -> hits 24h quota limit (2/2) -> rate_limited
    clock += 2_000_000;
    await service.tick();
    const rateLimited = service
      .getSnapshot()
      .incidents.find((i) => i.id === cooled.id)!;
    assert.equal(rateLimited.pendingReason, "rate_limited");
    assert.equal(dispatcher.started.length, 2);

    // 8. Restart persistence: observing reset, quota/cooldown preserved (RSAT-007)
    // Add an observing incident on another item before restart
    currentReports = [
      makeReport(
        "feishu-bridge",
        [
          makeItem({ id: "feishu.broken", capabilityId: "app-server", label: "Persistent Error", state: "unhealthy" }),
          makeItem({ id: "feishu.fresh", capabilityId: "app-server", label: "Fresh Observing", state: "unhealthy" }),
        ],
        clock,
      ),
    ];
    await service.tick();
    assert.ok(service.getSnapshot().incidents.some((i) => i.itemId === "feishu.fresh"));
    await service.dispose();

    // Restart with fresh store + service reading the same state.json
    const restartedStore = await RuntimeStatusTriageStore.create(dir, () => clock);
    const restartedService = new RuntimeStatusTriageService(
      registry,
      restartedStore,
      dispatcher,
      {
        pollIntervalMs: 60_000,
        startupWarmupMs: 0,
        recoveryStableMs: 60_000,
        clockJumpResetMs: 3_600_000,
        now: () => clock,
        policyOverride: () => policy,
      },
    );
    clock += 1_000_000; // simulate 16m downtime
    currentReports = [
      makeReport(
        "feishu-bridge",
        [makeItem({ id: "feishu.fresh", capabilityId: "app-server", label: "Fresh Observing", state: "unhealthy" })],
        clock,
      ),
    ];
    await restartedService.tick();
    const afterRestart = restartedService.getSnapshot();
    assert.equal(afterRestart.quota.usedInLast24Hours, 2, "24h quota must survive restart");
    const freshAfterRestart = afterRestart.incidents.find(
      (i) => i.itemId === "feishu.fresh",
    )!;
    assert.equal(
      freshAfterRestart.firstUnhealthyAt,
      clock,
      "observing timer must reset after restart",
    );
    assert.equal(freshAfterRestart.state, "observing");
    await restartedService.dispose();

    console.log(
      "runtime-status-triage verify: ALL 8 INVARIANTS PASSED (readiness, flapping, coalescing, confirmation, recovery, cooldown/quota, CAS/snooze, restart).",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

void main();
