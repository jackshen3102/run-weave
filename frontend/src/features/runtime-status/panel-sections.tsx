import { useMemoizedFn } from "ahooks";
import { Activity, AlertTriangle, ChevronRight, Copy } from "lucide-react";
import { useState } from "react";
import {
  runtimeStatusItemAttention,
  type RuntimeStatusCapabilityId,
  type RuntimeStatusCapabilitySnapshot,
  type RuntimeStatusItem,
} from "@runweave/shared/runtime-status";
import type { ManagedRuntimeService } from "@runweave/shared/service-management";
import type { RuntimeStatusTriageIncident } from "@runweave/shared/runtime-status-triage";
import { cn } from "../../lib/utils";
import { useTunnelStore } from "../tunnels/store";
import { useElectronRuntimeStats } from "../use-electron-runtime-stats";
import { copyRuntimeStatusText } from "./copy";
import { TriageIncidentInlineBox } from "./triage-incident-banner";
import type { RuntimeStatusTriageController } from "./use-runtime-status-triage";
import {
  CAPABILITY_LABELS,
  STATE_DOT,
  STATE_LABELS,
  formatObservedAt,
  isAwaitingLogin,
  type RootCauseIssue,
} from "./panel-model";

export function RuntimeStatusItemRow({
  item,
  service,
  onNavigateRoute,
}: {
  item: RuntimeStatusItem;
  service?: ManagedRuntimeService;
  onNavigateRoute: (route: string) => void;
}) {
  const attention = runtimeStatusItemAttention(item.capabilityId, item.state);
  const copy = useMemoizedFn(async (value: string) => {
    await copyRuntimeStatusText(value);
  });

  return (
    <div
      className="rounded-lg border border-border/60 bg-background/70 p-2.5"
      data-runtime-status-item={item.id}
      data-runtime-status-state={item.state}
      data-runtime-service={service?.id}
      data-runtime-installation={service?.installation}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-xs font-medium text-foreground">{item.label}</p>
            {service?.version ? (
              <span className="font-mono text-[10px] text-muted-foreground">
                v{service.version}
              </span>
            ) : null}
            {service?.installation === "restart-required" ? (
              <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                需重启
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{item.summary}</p>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <span
            className={cn(
              "h-2 w-2 rounded-full",
              attention === "warning" ? "bg-amber-500" : STATE_DOT[item.state],
            )}
          />
          {STATE_LABELS[item.state]}
        </span>
      </div>
      {item.recovery ? (
        <p className="mt-1.5 text-[11px] text-amber-700 dark:text-amber-300">
          {item.recovery.attempt === null
            ? "正在按 owner 恢复策略重试"
            : `重试 ${item.recovery.attempt}${item.recovery.maxAttempts === null ? "" : ` / ${item.recovery.maxAttempts}`}`}
        </p>
      ) : null}
      {item.dependsOn.length > 0 && item.state === "blocked" ? (
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          上游：{item.dependsOn.join("、")}
        </p>
      ) : null}
      {item.facts.length > 0 ? (
        <div className="mt-2 space-y-1 border-t border-border/40 pt-1.5">
          {item.facts.map((fact) => (
            <div
              key={fact.id}
              className="flex items-center justify-between gap-3 text-[11px]"
            >
              <span className="shrink-0 text-muted-foreground">
                {fact.label}
              </span>
              <span className="flex min-w-0 items-center gap-1">
                <span className="truncate font-mono">{fact.value}</span>
                {fact.copyable ? (
                  <button
                    type="button"
                    className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    aria-label={`复制${fact.label}`}
                    onClick={() => void copy(fact.value)}
                  >
                    <Copy className="h-3 w-3" />
                  </button>
                ) : null}
              </span>
            </div>
          ))}
        </div>
      ) : null}
      <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-muted-foreground/80">
        <span>更新于 {formatObservedAt(item.observedAt)}</span>
        <div className="flex items-center gap-2">
          {item.id.includes("electron.remote-access:") ? (
            <button
              type="button"
              className="text-[11px] underline hover:text-foreground"
              onClick={() => useTunnelStore.getState().setOpen(true)}
            >
              管理远程访问
            </button>
          ) : null}
          {item.navigation ? (
            <button
              type="button"
              className="inline-flex items-center gap-0.5 text-[11px] hover:text-foreground"
              onClick={() => onNavigateRoute(item.navigation!.route)}
            >
              {item.navigation.label}
              <ChevronRight className="h-3 w-3" />
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export function CapabilitySection({
  capability,
  items,
  serviceMap,
  forceOpen,
  onNavigateRoute,
}: {
  capability: RuntimeStatusCapabilitySnapshot;
  items: RuntimeStatusItem[];
  serviceMap: Map<string, ManagedRuntimeService>;
  forceOpen: boolean;
  onNavigateRoute: (route: string) => void;
}) {
  const attention = capability.attention;
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const open = manualOpen ?? (forceOpen || attention !== "none");
  const awaitingLogin = isAwaitingLogin(capability.items);

  return (
    <section
      className="overflow-hidden rounded-xl border border-border/70 bg-card/40"
      data-runtime-status-attention={attention}
      data-runtime-status-capability={capability.capabilityId}
      data-runtime-status-state={capability.state}
    >
      <button
        type="button"
        className="flex w-full items-center justify-between gap-3 bg-muted/25 px-3.5 py-2.5 text-left transition hover:bg-muted/40"
        aria-expanded={open}
        onClick={() => setManualOpen(!open)}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              attention === "warning"
                ? "bg-amber-500"
                : STATE_DOT[capability.state],
            )}
          />
          <span className="truncate text-xs font-medium text-foreground">
            {CAPABILITY_LABELS[capability.capabilityId]}
          </span>
          <span className="text-[11px] text-muted-foreground">
            · {items.length} 项
          </span>
        </div>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          {capability.state === "blocked" && awaitingLogin
            ? "待登录"
            : attention === "warning"
              ? "Warning"
              : STATE_LABELS[capability.state]}
          <ChevronRight
            className={cn("h-3.5 w-3.5 transition", open && "rotate-90")}
          />
        </span>
      </button>
      {open ? (
        <div className="space-y-2 border-t border-border/50 p-2.5">
          {items.map((item) => (
            <RuntimeStatusItemRow
              key={item.id}
              item={item}
              service={serviceMap.get(item.id)}
              onNavigateRoute={onNavigateRoute}
            />
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function RootCauseCard({
  issue,
  triageIncident,
  triage,
  onInspectCapability,
  onNavigateRoute,
}: {
  issue: RootCauseIssue;
  triageIncident?: RuntimeStatusTriageIncident;
  triage?: RuntimeStatusTriageController;
  onInspectCapability: (capabilityId: RuntimeStatusCapabilityId) => void;
  onNavigateRoute: (route: string) => void;
}) {
  const { item, attention, impactedCount } = issue;
  const isError = attention === "error";

  return (
    <div
      className={cn(
        "rounded-xl border p-3.5",
        isError
          ? "border-red-500/35 bg-red-500/[0.04]"
          : "border-amber-500/35 bg-amber-500/[0.05]",
      )}
      data-runtime-root-cause={item.id}
    >
      <div className="flex items-start justify-between gap-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <AlertTriangle
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                isError ? "text-red-500" : "text-amber-500",
              )}
            />
            <span className="text-sm font-medium text-foreground">
              {item.label}
            </span>
            <span className="rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {CAPABILITY_LABELS[item.capabilityId]}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{item.summary}</p>
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium",
            isError
              ? "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300"
              : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
          )}
        >
          {isError ? STATE_LABELS[item.state] : "Warning"}
        </span>
      </div>

      {item.recovery ? (
        <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300">
          {item.recovery.attempt === null
            ? "正在按 owner 恢复策略自动重试"
            : `自动重试进度：${item.recovery.attempt}${item.recovery.maxAttempts === null ? "" : ` / ${item.recovery.maxAttempts}`}`}
        </p>
      ) : null}

      {impactedCount > 0 ? (
        <p className="mt-1.5 text-[11px] text-muted-foreground">
          同时影响 {impactedCount} 个下游状态项（已自动折叠防刷屏）
        </p>
      ) : null}

      {triageIncident && triage?.snapshot ? (
        <TriageIncidentInlineBox
          incident={triageIncident}
          now={triage.snapshot.generatedAt}
          readinessReady={triage.snapshot.readiness === "ready"}
          busy={triage.busyIncidentId === triageIncident.id}
          onTrigger={(id) => void triage.trigger(id)}
          onSnooze={(id, mode) => void triage.snooze(id, mode)}
          onUnsnooze={(id) => void triage.unsnooze(id)}
          onDismiss={(id) => void triage.dismiss(id)}
          onNavigateRoute={onNavigateRoute}
        />
      ) : null}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-2">
        <span className="text-[10px] text-muted-foreground">
          更新于 {formatObservedAt(item.observedAt)}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          {item.id.includes("electron.remote-access:") ? (
            <button
              type="button"
              className="text-xs font-medium text-foreground underline underline-offset-2"
              onClick={() => useTunnelStore.getState().setOpen(true)}
            >
              管理远程访问
            </button>
          ) : null}
          {item.navigation ? (
            <button
              type="button"
              className="inline-flex items-center gap-0.5 text-xs font-medium text-foreground hover:underline"
              onClick={() => onNavigateRoute(item.navigation!.route)}
            >
              {item.navigation.label}
              <ChevronRight className="h-3 w-3" />
            </button>
          ) : null}
          <button
            type="button"
            className="inline-flex items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => onInspectCapability(item.capabilityId)}
          >
            定位详情
            <ChevronRight className="h-3 w-3" />
          </button>
        </div>
      </div>
    </div>
  );
}

export function LocalResourceFooter({
  onOpenSystemMonitor,
}: {
  onOpenSystemMonitor: () => void;
}) {
  const { snapshot, error } = useElectronRuntimeStats();
  if (window.electronAPI?.isElectron !== true) return null;
  const cpu = snapshot
    ? snapshot.electron.totalCpuPercent + (snapshot.backend.cpuPercent ?? 0)
    : null;
  const memory = snapshot
    ? snapshot.electron.totalMemoryMb + (snapshot.backend.memoryMb ?? 0)
    : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
        <Activity className="h-3.5 w-3.5" />
        <span>
          本机 CPU {cpu === null ? "--" : `${cpu.toFixed(1)}%`} · RAM{" "}
          {memory ?? "--"} MB
        </span>
        {error ? (
          <span className="text-[11px] text-amber-600">（{error}）</span>
        ) : null}
      </span>
      <button
        type="button"
        className="inline-flex items-center gap-0.5 text-xs font-medium text-muted-foreground hover:text-foreground"
        onClick={onOpenSystemMonitor}
      >
        System Monitor
        <ChevronRight className="h-3 w-3" />
      </button>
    </div>
  );
}
