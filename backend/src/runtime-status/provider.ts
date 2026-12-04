import { runtimeBuildInfo, runtimeVersionFacts, runtimeInstallationFacts } from "@runweave/shared/runtime-version";
import { readInstalledRuntimeBuild } from "@runweave/config-node";
import backendPackage from "../../package.json" with { type: "json" };
import type {
  RuntimeStatusItem,
  RuntimeStatusReport,
  RuntimeStatusState,
} from "@runweave/shared/runtime-status";
import type { AppServerEventConsumerStatusSnapshot } from "../app-server/event-consumer";
import type { EvolutionRuntime } from "../evolution/runtime";
import type { RuntimeStatusWorkspaceServiceManager } from "./workspace-service-manager";
import type { HookDiagnosticService } from "../terminal/hook-diagnostics/service";
import type { AgentToolchainService } from "../agent-toolchain/service";

import { readNodeCliVersion } from "./cli-version";

const backendBuild = runtimeBuildInfo({ version: `${backendPackage.version}-dev`, sourceRevision: process.env.RUNWEAVE_SOURCE_REVISION });

const BACKEND_REPORT_VALID_FOR_MS = 15_000;

export interface AppServerIntegrationStatus {
  state: "checking" | "disabled" | "unconfigured" | "unhealthy";
  summary: string;
  observedAt: number;
}

export interface BackendRuntimeStatusInput {
  serviceInstanceId: string;
  listener: { baseUrl: string; host: string; port: number } | null;
  activityStoreAvailable: boolean;
  eventConsumer: AppServerEventConsumerStatusSnapshot | null;
  appServerIntegration: AppServerIntegrationStatus;
  evolution: ReturnType<EvolutionRuntime["getStatusSnapshot"]>;
  workspaceServiceManager: RuntimeStatusWorkspaceServiceManager;
  hookDiagnostics: HookDiagnosticService;
  agentToolchain: AgentToolchainService;
}

export async function createBackendRuntimeStatusReport(
  services: BackendRuntimeStatusInput,
  now = Date.now(),
): Promise<RuntimeStatusReport> {
  const listener = services.listener;
  const cliVersion = await readNodeCliVersion();
  const items: RuntimeStatusItem[] = [
    {
      id: "backend.process",
      capabilityId: "node",
      label: "Backend process",
      state: listener ? "healthy" : "checking",
      summary: listener ? "Backend 正在监听" : "Backend 正在启动",
      observedAt: now,
      dependsOn: [],
      recovery: null,
      facts: [
        ...runtimeVersionFacts(backendBuild),
        ...runtimeInstallationFacts(backendBuild, readInstalledRuntimeBuild(process.argv[1])),
        ...(listener ? [
            {
              id: "backend.address",
              label: "地址",
              value: listener.baseUrl,
              kind: "address",
              copyable: true,
            },
            {
              id: "backend.port",
              label: "端口",
              value: String(listener.port),
              kind: "port",
              copyable: true,
            },
          ] as const : []),
      ],
      navigation: null,
    },
    {
      id: "backend.activity-store",
      capabilityId: "background-tasks",
      label: "Activity store",
      state: services.activityStoreAvailable ? "healthy" : "unhealthy",
      summary: services.activityStoreAvailable
        ? "Activity store worker 可用"
        : "Activity store 不可用",
      observedAt: now,
      dependsOn: ["backend.process"],
      recovery: null,
      facts: [],
      navigation: { label: "Activity", route: "/activity" },
    },
    buildEventConsumerItem(services.eventConsumer, services.appServerIntegration, now),
    buildEvolutionItem(services.evolution, now),
    services.hookDiagnostics.runtimeStatusItem(now),
    ...(await services.agentToolchain.runtimeStatusItems(now)),
    ...(await services.workspaceServiceManager.getRuntimeStatusItems(now)),
  ];

  if (cliVersion) {
    items.push({
      id: "backend.cli-version", capabilityId: "node", label: "CLI（节点 rw）",
      state: "healthy", summary: "已读取此节点 PATH 中的 rw 版本（最多缓存 60 秒）",
      observedAt: now, dependsOn: [], recovery: null,
      facts: runtimeVersionFacts(cliVersion), navigation: null,
    });
  }

  return {
    protocolVersion: 1,
    target: { kind: "node", nodeId: services.serviceInstanceId },
    source: {
      id: "backend",
      runtime: "backend",
      instanceId: services.serviceInstanceId,
      capabilityId: "node",
    },
    observedAt: now,
    validForMs: BACKEND_REPORT_VALID_FOR_MS,
    items,
  };
}

function buildEventConsumerItem(
  snapshot: AppServerEventConsumerStatusSnapshot | null,
  integration: AppServerIntegrationStatus,
  now: number,
): RuntimeStatusItem {
  if (!snapshot) {
    return statusItem(
      "backend.app-server-event-consumer",
      "app-server",
      "App Server event consumer",
      integration.state,
      integration.summary,
      integration.observedAt,
    );
  }
  const elapsed = snapshot.failureSince
    ? Math.max(0, now - snapshot.failureSince)
    : 0;
  const state: RuntimeStatusState =
    snapshot.state === "connected"
      ? "healthy"
      : snapshot.state === "stopped"
        ? "disabled"
        : snapshot.failureSince && elapsed >= 60_000
          ? "unhealthy"
          : "recovering";
  return {
    ...statusItem(
      "backend.app-server-event-consumer",
      "app-server",
      "App Server event consumer",
      state,
      state === "healthy"
        ? "事件流已连接"
        : state === "unhealthy"
          ? "事件流持续断开"
          : state === "disabled"
            ? "事件消费已停止"
            : "事件流正在重连",
      snapshot.observedAt,
    ),
    recovery:
      state === "recovering" || state === "unhealthy"
        ? {
            startedAt: snapshot.failureSince ?? snapshot.observedAt,
            attempt: snapshot.reconnectAttempt,
            maxAttempts: null,
            nextAttemptAt: snapshot.nextAttemptAt,
            deadlineAt: (snapshot.failureSince ?? snapshot.observedAt) + 60_000,
          }
        : null,
  };
}

function buildEvolutionItem(
  snapshot: ReturnType<EvolutionRuntime["getStatusSnapshot"]>,
  now: number,
): RuntimeStatusItem {
  if (!snapshot.enabled) {
    return statusItem(
      "backend.evolution-maintenance",
      "background-tasks",
      "Evolution maintenance",
      "disabled",
      snapshot.frozen
        ? "历史 Evolution 后台调度已冻结归档（知识演进已收敛至 Experience + Eval + Curate）"
        : "Evolution store 未启用",
      now,
    );
  }
  const freshnessAt = snapshot.activeExecution
    ? snapshot.lastLeaseHeartbeatAt
    : snapshot.lastMaintenanceCompletedAt;
  const fresh = freshnessAt !== null && now - freshnessAt <= 15_000;
  const state: RuntimeStatusState =
    snapshot.consecutiveMaintenanceFailures >= 3
      ? "unhealthy"
      : fresh || snapshot.maintenanceRunning
        ? "healthy"
        : snapshot.lastMaintenanceCompletedAt === null &&
            now - snapshot.startedAt <= 15_000
          ? "recovering"
          : "unhealthy";
  return statusItem(
    "backend.evolution-maintenance",
    "background-tasks",
    "Evolution maintenance",
    state,
    snapshot.activeExecution
      ? state === "healthy"
        ? "Evolution run lease 正常"
        : "Evolution run lease 已过期"
      : state === "healthy"
        ? "Maintenance 周期正常"
        : state === "recovering"
          ? "等待首轮 maintenance"
          : "Maintenance 已超过三个周期未完成",
    freshnessAt ?? snapshot.lastMaintenanceStartedAt ?? snapshot.startedAt,
  );
}

function statusItem(
  id: string,
  capabilityId: RuntimeStatusItem["capabilityId"],
  label: string,
  state: RuntimeStatusState,
  summary: string,
  observedAt: number,
): RuntimeStatusItem {
  return {
    id,
    capabilityId,
    label,
    state,
    summary,
    observedAt,
    dependsOn: ["backend.process"],
    recovery: null,
    facts: [],
    navigation: null,
  };
}
