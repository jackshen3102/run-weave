import { exportDesktopDiagnostics } from "../desktop/diagnostics.js";
import { runtimeBuildInfo, runtimeVersionFacts, runtimeInstallationFacts } from "@runweave/shared/runtime-version";
import { app, BrowserWindow, Notification, clipboard, ipcMain } from "electron";
import { configuration, startLocalRuntimeStatusReporter, readInstalledRuntimeBuild } from "@runweave/config-node";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  isRuntimeStatusCapabilityId,
  type RuntimeStatusCapabilityId,
  type RuntimeStatusFact,
  type RuntimeStatusItem,
  type RuntimeStatusReport,
} from "@runweave/shared/runtime-status";
import type {
  RemoteAccessRuntime,
  TunnelHostRuntime,
} from "@runweave/shared/tunnels";
import { getTerminalBrowserProfileRuntimeStates } from "../browser/profile/runtime.js";
import type { DesktopCompanionAgent } from "../companion/agent.js";
import { desktopRuntime } from "../desktop/runtime-state.js";
import { resolveLocalConnectionAddresses } from "../desktop/connection-address.js";

import { getTunnelRuntimeSnapshot } from "../tunnels/ipc.js";
import { isSshAuthErrorCode } from "../tunnels/ssh-process.js";

const electronInstanceId =
  process.env.RUNWEAVE_DESKTOP_INSTANCE_ID?.trim() ||
  `electron:${process.pid}:${randomUUID()}`;

export function buildElectronRuntimeStatusReport(options: {
  companion: DesktopCompanionAgent | null;
  companionEnabled: boolean;
  managesPackagedBackend?: boolean;
  now?: number;
}): RuntimeStatusReport {
  const now = options.now ?? Date.now();
  const browserEnabled = configuration().get<boolean>("desktop.browser.localEnabled", true) !== false;
  const backend = desktopRuntime.packagedBackendState;
  const backendAvailable =
    options.managesPackagedBackend === false || backend.available;
  const addresses = resolveLocalConnectionAddresses(backend.backendUrl);
  const addressFacts: RuntimeStatusFact[] = [];
  if (addresses.primary) {
    addressFacts.push({
      id: "electron.local-network.primary",
      label: "局域网地址",
      value: addresses.primary,
      kind: "address",
      copyable: true,
    });
  }
  for (const [index, candidate] of addresses.candidates.slice(1).entries()) {
    addressFacts.push({
      id: `electron.local-network.candidate-${index + 1}`,
      label: "候选地址",
      value: candidate,
      kind: "address",
      copyable: true,
    });
  }
  if (addresses.loopback) {
    addressFacts.push({
      id: "electron.local-network.loopback",
      label: "本机地址",
      value: addresses.loopback,
      kind: "address",
      copyable: true,
    });
  }

  const companion = options.companion?.getStatusSnapshot();
  const items: RuntimeStatusItem[] = [
    {
      ...item(
        "electron.process",
        "Electron process",
        "healthy",
        "Electron 主进程可响应",
        now,
      ),
      dependsOn: [],
      facts: [...runtimeVersionFacts({ ...runtimeBuildInfo(), version: app.getVersion() }),
        ...runtimeInstallationFacts(runtimeBuildInfo(), readInstalledRuntimeBuild(path.join(app.getAppPath(), "dist", "main.cjs")))],
    },
    {
      ...item(
        "electron.packaged-backend",
        "Packaged Backend",
        options.managesPackagedBackend === false
          ? "disabled"
          : backend.available
          ? "healthy"
          : desktopRuntime.packagedBackendRestartPromise
            ? "recovering"
            : "unhealthy",
        options.managesPackagedBackend === false
          ? "Backend 由外部 Dev Session 管理"
          : backend.available
          ? "本机 Backend 已就绪"
          : desktopRuntime.packagedBackendRestartPromise
            ? "本机 Backend 正在启动"
            : "本机 Backend 不可用",
        now,
      ),
      facts: backend.backendUrl
        ? [
            {
              id: "electron.packaged-backend.address",
              label: "地址",
              value: backend.backendUrl,
              kind: "address",
              copyable: true,
            },
          ]
        : [],
    },
    {
      ...item(
        "electron.local-network",
        "Local network",
        !backendAvailable
          ? "blocked"
          : addresses.primary
            ? "healthy"
            : "unhealthy",
        backendAvailable && addresses.primary
          ? "局域网地址可用"
          : "仅本机可用",
        now,
      ),
      dependsOn:
        options.managesPackagedBackend === false
          ? []
          : ["electron.packaged-backend"],
      facts: addressFacts,
    },
    {
      ...item(
        "electron.cdp-proxy",
        "CDP Proxy",
        !browserEnabled ? "disabled" : desktopRuntime.cdpProxy ? "healthy" : "unhealthy",
        !browserEnabled ? "本机 Browser 未启用，不检查 CDP Proxy" : desktopRuntime.cdpProxy ? "CDP Proxy 已监听" : "CDP Proxy 不可用",
        now,
      ),
      facts: desktopRuntime.cdpProxy
        ? [
            {
              id: "electron.cdp-proxy.port",
              label: "端口",
              value: String(desktopRuntime.cdpProxy.port),
              kind: "port",
              copyable: true,
            },
          ]
        : [],
    },
    buildCompanionItem(options.companionEnabled, companion, now),
    ...remoteAccessItems(now),
    ...remoteDesktopItems(now),
    ...getTerminalBrowserProfileRuntimeStates().map((profile) => {
      const expected =
        browserEnabled && profile.proxyMode === "whistle" &&
        (profile.visibleViewCount > 0 || profile.cdpConnectionCount > 0);
      const state = !expected
        ? "disabled"
        : profile.whistle.status === "ready"
          ? "healthy"
          : profile.whistle.status === "starting"
            ? "recovering"
            : "unhealthy";
      return {
        ...item(
          `electron.whistle:${profile.profileId}`,
          `Whistle ${profile.profileId}`,
          state,
          !expected
            ? "Profile 未使用代理"
            : state === "healthy"
              ? "Whistle 已就绪"
              : state === "recovering"
                ? "Whistle 正在启动"
                : `Whistle 启动失败${profile.whistle.error?.code ? ` (${profile.whistle.error.code})` : ""}`,
          now,
        ),
        facts: expected
          ? [
              {
                id: "electron.whistle.port",
                label: "端口",
                value: String(profile.whistle.port),
                kind: "port" as const,
                copyable: true,
              },
            ]
          : [],
      };
    }),
  ];

  return {
    protocolVersion: 1,
    target: { kind: "local-host" },
    source: {
      id: "electron",
      runtime: "electron",
      instanceId: electronInstanceId,
      capabilityId: "desktop",
    },
    observedAt: now,
    validForMs: 15_000,
    items,
  };
}

export function registerRuntimeStatusHandlers(options: {
  getCompanion: () => DesktopCompanionAgent | null;
  isCompanionEnabled: () => boolean;
}): void {
  const stopReporting = startLocalRuntimeStatusReporter("electron", () => buildElectronRuntimeStatusReport({
    companion: options.getCompanion(), companionEnabled: options.isCompanionEnabled(),
    managesPackagedBackend: process.env.RUNWEAVE_MANAGES_PACKAGED_BACKEND?.trim() !== "false",
  }));
  app.once("will-quit", () => { void stopReporting(); });
  const requireMainRenderer = (senderId: number): BrowserWindow => {
    const mainWindow = desktopRuntime.mainWindow;
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      mainWindow.webContents.id !== senderId
    ) {
      throw new Error("Main window sender required");
    }
    return mainWindow;
  };
  ipcMain.handle("runtime-status:get-report", (event) => {
    requireMainRenderer(event.sender.id);
    return buildElectronRuntimeStatusReport({
      companion: options.getCompanion(),
      companionEnabled: options.isCompanionEnabled(),
      managesPackagedBackend:
        process.env.RUNWEAVE_MANAGES_PACKAGED_BACKEND?.trim() !== "false",
    });
  });
  ipcMain.handle("runtime-status:export-diagnostics", event => {
    requireMainRenderer(event.sender.id);
    exportDesktopDiagnostics();
  });
  ipcMain.handle("runtime-status:configuration", (event) => {
    requireMainRenderer(event.sender.id);
    const status = configuration().status();
    return { ...status, values: {}, consumers: Object.fromEntries(Object.entries(status.consumers).filter(([key]) => key.startsWith("desktop.") || key === "updates")) };
  });
  ipcMain.handle("runtime-status:copy-text", (event, value: unknown): boolean => {
    requireMainRenderer(event.sender.id);
    if (typeof value !== "string" || value.length === 0 || value.length > 2_048) {
      throw new Error("Invalid runtime status copy value");
    }
    clipboard.writeText(value);
    return true;
  });
  ipcMain.handle("runtime-status:notify", (event, input: unknown): boolean => {
    const mainWindow = requireMainRenderer(event.sender.id);
    if (mainWindow.isVisible() && mainWindow.isFocused()) return false;
    if (!isNotificationInput(input))
      throw new Error("Invalid runtime status notification");
    new Notification({
      title: input.title,
      body: input.body,
      silent: true,
    }).show();
    return true;
  });
}

function buildCompanionItem(
  enabled: boolean,
  snapshot: ReturnType<DesktopCompanionAgent["getStatusSnapshot"]> | undefined,
  now: number,
): RuntimeStatusItem {
  if (!enabled)
    return item(
      "electron.companion",
      "Companion",
      "disabled",
      "Companion 未启用",
      now,
    );
  const state = snapshot?.ready
    ? "healthy"
    : snapshot?.failureSince && now - snapshot.failureSince >= 30_000
      ? "unhealthy"
      : "recovering";
  return {
    ...item(
      "electron.companion",
      "Companion",
      state,
      state === "healthy"
        ? "Companion 已就绪"
        : state === "unhealthy"
          ? "Companion 持续启动失败"
          : "Companion 正在启动",
      snapshot?.observedAt ?? now,
    ),
    recovery:
      state === "healthy"
        ? null
        : {
            startedAt: snapshot?.failureSince ?? now,
            attempt: snapshot?.restartAttempt ?? 0,
            maxAttempts: null,
            nextAttemptAt: snapshot?.nextAttemptAt ?? null,
            deadlineAt: (snapshot?.failureSince ?? now) + 30_000,
          },
  };
}

function item(
  id: string,
  label: string,
  state: RuntimeStatusItem["state"],
  summary: string,
  observedAt: number,
): RuntimeStatusItem {
  return {
    id,
    capabilityId: "desktop",
    label,
    state,
    summary,
    observedAt,
    dependsOn: ["electron.process"],
    recovery: null,
    facts: [],
    navigation: null,
  };
}

function isNotificationInput(value: unknown): value is {
  capabilityId: RuntimeStatusCapabilityId;
  title: string;
  body: string;
} {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  const safeText = (text: unknown, max: number) =>
    typeof text === "string" &&
    text.trim().length > 0 &&
    text.length <= max &&
    !text.includes("://") &&
    !text.startsWith("/");
  return (
    Object.keys(candidate).every((key) =>
      ["capabilityId", "title", "body"].includes(key),
    ) &&
    isRuntimeStatusCapabilityId(candidate.capabilityId) &&
    safeText(candidate.title, 160) &&
    safeText(candidate.body, 512)
  );
}

function tunnelRelayState(
  runtime: TunnelHostRuntime | undefined,
  remote: RemoteAccessRuntime | undefined,
  now: number,
): RuntimeStatusItem["state"] {
  if (
    runtime?.state === "ready" &&
    remote?.state === "ready" &&
    now - (remote.checkedAt ?? 0) < 30_000
  ) {
    return "healthy";
  }
  const hostAuthBlocked =
    runtime?.state === "failed" && isSshAuthErrorCode(runtime.error?.code);
  const hostFailed = runtime?.state === "failed" && !hostAuthBlocked;
  const childAuthBlocked =
    remote?.state === "needs_auth" ||
    (remote?.state === "failed" && isSshAuthErrorCode(remote.error?.code));
  const childFailed = remote?.state === "failed" && !childAuthBlocked;
  if (hostFailed || childFailed) return "unhealthy";
  if (hostAuthBlocked || childAuthBlocked) return "blocked";
  if (runtime?.state === "disconnected") return "disabled";
  return "recovering";
}

function remoteAccessItems(now: number): RuntimeStatusItem[] {
  const snapshot = getTunnelRuntimeSnapshot();
  return (snapshot?.config.hosts ?? [])
    .filter((h) => h.remoteAccess?.enabled)
    .map((host) => {
      const runtime = snapshot?.hosts.find((h) => h.hostId === host.id);
      const remote = runtime?.remoteAccess;
      const state = tunnelRelayState(runtime, remote, now);
      const healthy = state === "healthy";
      const disconnected = runtime?.state === "disconnected";
      return {
        ...item(
          `electron.remote-access:${host.id}`,
          `远程访问本机 · ${host.name}`,
          state,
          healthy
            ? "中转入口已验证，手机仍需接入相同网络或 VPN"
            : (runtime?.error?.message ??
                remote?.error?.message ??
                (disconnected
                  ? "主机已断开，连接后恢复远程访问"
                  : "正在连接并检查中转入口")),
          now,
        ),
        facts: [
          {
            id: `remote-access.address:${host.id}`,
            label: "中转地址",
            value: `http://${host.remoteAccess!.listenAddress}:${host.remoteAccess!.port}`,
            kind: "address" as const,
            copyable: true,
          },
        ],
      };
    });
}

function remoteDesktopItems(now: number): RuntimeStatusItem[] {
  const snapshot = getTunnelRuntimeSnapshot();
  return (snapshot?.config.hosts ?? []).filter((h) => h.remoteDesktop?.enabled).map((host) => {
    const runtime = snapshot?.hosts.find((h) => h.hostId === host.id);
    const remote = runtime?.remoteDesktop;
    const state = tunnelRelayState(runtime, remote, now);
    const healthy = state === "healthy";
    const disconnected = runtime?.state === "disconnected";
    return {
      ...item(`electron.remote-desktop:${host.id}`, `RemoteDesk 中转 · ${host.name}`,
        state,
        healthy ? "TLS 中转与 Host 证书已验证，画面和控制需在手机确认" :
          (runtime?.error?.message ?? remote?.error?.message ?? (disconnected ? "主机已断开" : "正在检查 RemoteDesk 中转")), now),
      facts: [{ id: `remote-desktop.address:${host.id}`, label: "远控地址",
        value: `${host.remoteDesktop!.listenAddress}:${host.remoteDesktop!.port}`, kind: "address" as const, copyable: true }],
    };
  });
}
