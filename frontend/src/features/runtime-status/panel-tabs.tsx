import { CheckCircle2, ChevronRight, Monitor, SlidersHorizontal } from "lucide-react";
import {
  type RuntimeStatusCapabilityId,
  type RuntimeStatusCapabilitySnapshot,
  type RuntimeStatusItem,
} from "@runweave/shared/runtime-status";
import type { ManagedRuntimeService } from "@runweave/shared/service-management";
import { cn } from "../../lib/utils";
import type {
  CapabilityFilter,
  PanelTab,
  RootCauseIssue,
} from "./panel-model";
import { CapabilitySection, RootCauseCard } from "./panel-sections";
import type { RuntimeStatusNodeView } from "./registry";
import {
  TriagePolicyStrip,
  TriageRecentResolvedList,
} from "./triage-incident-banner";
import type { RuntimeStatusTriageController } from "./use-runtime-status-triage";
import { RuntimeVersions } from "./versions";

export function RuntimeStatusOverviewTab({
  awaitingLogin,
  rootCauseIssues,
  enabledItemCount,
  disabledItemCount,
  restartServices,
  activeNodeTone,
  embedded,
  triage,
  onInspectCapability,
  onNavigateRoute,
  onOpenTriageSettings,
  onSelectTab,
}: {
  awaitingLogin: boolean;
  rootCauseIssues: RootCauseIssue[];
  enabledItemCount: number;
  disabledItemCount: number;
  restartServices: ManagedRuntimeService[];
  activeNodeTone: { dot: string; label: string } | null;
  embedded: boolean;
  triage?: RuntimeStatusTriageController;
  onInspectCapability: (capabilityId: RuntimeStatusCapabilityId) => void;
  onNavigateRoute: (route: string) => void;
  onOpenTriageSettings: () => void;
  onSelectTab: (tab: PanelTab, filter?: CapabilityFilter) => void;
}) {
  const incidentByItemId = new Map(
    (triage?.snapshot?.incidents ?? [])
      .filter((item) => item.state !== "resolved")
      .map((item) => [item.itemId, item] as const),
  );
  return (
    <>
      {triage?.snapshot ? (
        <TriagePolicyStrip
          snapshot={triage.snapshot}
          embedded={embedded}
          onOpenSettings={onOpenTriageSettings}
        />
      ) : null}
      {triage?.error ? (
        <p role="alert" className="text-xs text-red-500">
          {triage.error}
        </p>
      ) : null}
      {awaitingLogin ? (
        <div className="rounded-xl border border-border/70 bg-muted/30 p-4 text-xs text-muted-foreground">
          服务可连接，登录后查看详细运行状态。
        </div>
      ) : rootCauseIssues.length > 0 ? (
        <div className="space-y-2.5">
          {rootCauseIssues.map((issue) => (
            <RootCauseCard
              key={issue.item.id}
              issue={issue}
              triageIncident={incidentByItemId.get(issue.item.id)}
              triage={triage}
              onInspectCapability={onInspectCapability}
              onNavigateRoute={onNavigateRoute}
            />
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.06] p-4">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                所有已启用能力运行正常
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                已启用 {enabledItemCount} 项状态均健康
                {disabledItemCount > 0
                  ? `，另有 ${disabledItemCount} 项未启用服务已默认隐藏`
                  : ""}
                。
              </p>
              <button
                type="button"
                className="mt-2.5 inline-flex items-center gap-0.5 text-xs font-medium text-emerald-700 hover:underline dark:text-emerald-300"
                onClick={() => onSelectTab("capabilities")}
              >
                查看全部能力与服务
                <ChevronRight className="h-3 w-3" />
              </button>
            </div>
          </div>
        </div>
      )}

      {restartServices.length > 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs">
          <div className="min-w-0">
            <span className="font-medium text-amber-800 dark:text-amber-200">
              {restartServices.length} 个组件待重启生效：
            </span>
            <span className="text-amber-700/90 dark:text-amber-300/90">
              {restartServices.map((service) => service.label).join("、")}
            </span>
          </div>
          <button
            type="button"
            className="shrink-0 font-medium text-amber-800 underline underline-offset-2 dark:text-amber-200"
            onClick={() => onSelectTab("versions")}
          >
            查看版本
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-3 gap-2">
        <button
          type="button"
          className="rounded-lg border border-border/60 bg-background/60 p-2.5 text-left transition hover:border-border"
          onClick={() => onSelectTab("capabilities", "enabled")}
        >
          <p className="text-[11px] text-muted-foreground">当前节点</p>
          <p className="mt-1 inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                activeNodeTone?.dot ?? "bg-slate-400",
              )}
            />
            {activeNodeTone?.label ?? "检查中"}
          </p>
        </button>
        <button
          type="button"
          className="rounded-lg border border-border/60 bg-background/60 p-2.5 text-left transition hover:border-border"
          onClick={() => onSelectTab("capabilities", "enabled")}
        >
          <p className="text-[11px] text-muted-foreground">已启用项</p>
          <p className="mt-1 text-xs font-medium text-foreground">
            {enabledItemCount} 项
            {disabledItemCount > 0 ? (
              <span className="ml-1 font-normal text-muted-foreground">
                (+{disabledItemCount} 停用)
              </span>
            ) : null}
          </p>
        </button>
        <button
          type="button"
          className="rounded-lg border border-border/60 bg-background/60 p-2.5 text-left transition hover:border-border"
          onClick={() => onSelectTab("versions")}
        >
          <p className="text-[11px] text-muted-foreground">版本与环境</p>
          <p className="mt-1 text-xs font-medium text-foreground">
            {restartServices.length > 0
              ? `${restartServices.length} 项待重启`
              : "查看构建"}
          </p>
        </button>
      </div>

      {triage ? (
        <TriageRecentResolvedList
          triage={triage}
          onNavigateRoute={onNavigateRoute}
        />
      ) : null}
    </>
  );
}

export function RuntimeStatusCapabilitiesTab({
  nodeId,
  capFilter,
  enabledItemCount,
  issueItemCount,
  totalItemCount,
  filteredCapabilities,
  serviceMap,
  focusedCapabilityId,
  onFilterChange,
  onNavigateRoute,
}: {
  nodeId: string;
  capFilter: CapabilityFilter;
  enabledItemCount: number;
  issueItemCount: number;
  totalItemCount: number;
  filteredCapabilities: Array<{
    capability: RuntimeStatusCapabilitySnapshot;
    items: RuntimeStatusItem[];
  }>;
  serviceMap: Map<string, ManagedRuntimeService>;
  focusedCapabilityId: RuntimeStatusCapabilityId | null;
  onFilterChange: (next: CapabilityFilter) => void;
  onNavigateRoute: (route: string) => void;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        {(
          [
            ["enabled", `已启用 (${enabledItemCount})`],
            ["issues", `仅异常/需关注 (${issueItemCount})`],
            ["all", `全部含停用 (${totalItemCount})`],
          ] as const
        ).map(([filterKey, label]) => (
          <button
            key={filterKey}
            type="button"
            className={cn(
              "rounded-full border px-2.5 py-1 text-[11px] font-medium transition",
              capFilter === filterKey
                ? "border-foreground bg-foreground text-background"
                : "border-border/70 bg-background text-muted-foreground hover:text-foreground",
            )}
            onClick={() => onFilterChange(filterKey)}
          >
            {label}
          </button>
        ))}
      </div>
      {filteredCapabilities.length === 0 ? (
        <p className="py-8 text-center text-xs text-muted-foreground">
          当前筛选条件下没有状态项。
        </p>
      ) : (
        <div className="space-y-2">
          {filteredCapabilities.map(({ capability, items }) => (
            <CapabilitySection
              key={`${nodeId}:${capability.capabilityId}:${capFilter}`}
              capability={capability}
              items={items}
              serviceMap={serviceMap}
              forceOpen={
                capFilter === "issues" ||
                focusedCapabilityId === capability.capabilityId
              }
              onNavigateRoute={onNavigateRoute}
            />
          ))}
        </div>
      )}
    </>
  );
}

export function RuntimeStatusVersionsTab({
  activeNode,
  allItems,
  restartServices,
  embedded,
  hasDesktopConfig,
  onOpenSettingsPage,
}: {
  activeNode: RuntimeStatusNodeView;
  allItems: RuntimeStatusItem[];
  restartServices: ManagedRuntimeService[];
  embedded: boolean;
  hasDesktopConfig: boolean;
  onOpenSettingsPage: (page: "advanced" | "desktop") => void;
}) {
  return (
    <>
      {restartServices.length > 0 ? (
        <div className="rounded-xl border border-amber-500/35 bg-amber-500/[0.06] px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
          以下组件已安装新产物但尚未重启生效：
          <strong>{restartServices.map((s) => s.label).join("、")}</strong>
          ，请通过对应服务的更新或重启入口生效。
        </div>
      ) : null}
      <RuntimeVersions
        items={allItems}
        reports={activeNode.reports}
        includeFrontend
      />
      {!embedded ? (
        <div className="grid gap-2 sm:grid-cols-2">
          <button
            type="button"
            className="flex items-start justify-between gap-2 rounded-xl border border-border/70 bg-muted/25 p-3 text-left transition hover:bg-muted/50"
            onClick={() => onOpenSettingsPage("advanced")}
          >
            <div>
              <p className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground" />
                节点配置管理
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                在设置页查看、编辑并重载当前节点配置
              </p>
            </div>
            <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
          {hasDesktopConfig ? (
            <button
              type="button"
              className="flex items-start justify-between gap-2 rounded-xl border border-border/70 bg-muted/25 p-3 text-left transition hover:bg-muted/50"
              onClick={() => onOpenSettingsPage("desktop")}
            >
              <div>
                <p className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Monitor className="h-3.5 w-3.5 text-muted-foreground" />
                  本台桌面诊断
                </p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  查看浏览器、隧道与伴随窗口的本地配置状态
                </p>
              </div>
              <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
