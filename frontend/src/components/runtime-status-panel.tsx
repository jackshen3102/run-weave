import { useMemoizedFn } from "ahooks";
import {
  Check,
  ChevronRight,
  Copy,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  runtimeStatusItemAttention,
  type RuntimeStatusCapabilityId,
} from "@runweave/shared/runtime-status";
import { copyRuntimeStatusText } from "../features/runtime-status/copy";
import {
  extractRootCauseIssues,
  isAwaitingLogin,
  nodeStatusTone,
  type CapabilityFilter,
  type PanelTab,
} from "../features/runtime-status/panel-model";
import { LocalResourceFooter } from "../features/runtime-status/panel-sections";
import {
  RuntimeStatusCapabilitiesTab,
  RuntimeStatusOverviewTab,
  RuntimeStatusVersionsTab,
} from "../features/runtime-status/panel-tabs";
import {
  buildRuntimeServiceMap,
  listRestartRequiredServices,
} from "../features/runtime-status/services";
import { useRuntimeStatus } from "../features/runtime-status/use-runtime-status";
import { useRuntimeStatusTriage } from "../features/runtime-status/use-runtime-status-triage";
import { useSettingsNavigation } from "../features/settings/navigation";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "./ui/sheet";

export function RuntimeStatusPanel({
  apiBase,
  token,
  embedded = false,
}: {
  apiBase: string;
  token: string | null;
  embedded?: boolean;
}) {
  const { nodes, panelOpen, setPanelOpen, refresh, refreshing } =
    useRuntimeStatus();
  const triage = useRuntimeStatusTriage(apiBase, token, embedded || panelOpen);
  const navigate = useNavigate();
  const openSettings = useSettingsNavigation();
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<PanelTab>("overview");
  const [capFilter, setCapFilter] = useState<CapabilityFilter>("enabled");
  const [focusedCapabilityId, setFocusedCapabilityId] =
    useState<RuntimeStatusCapabilityId | null>(null);
  const [copiedAddress, setCopiedAddress] = useState(false);

  const activeNode = useMemo(() => {
    if (nodes.length === 0) return null;
    if (selectedNodeId) {
      const matched = nodes.find((node) => node.id === selectedNodeId);
      if (matched) return matched;
    }
    return (
      nodes.find((node) => node.roles.includes("current")) ?? nodes[0] ?? null
    );
  }, [nodes, selectedNodeId]);

  const allItems = useMemo(
    () =>
      activeNode
        ? activeNode.capabilities.flatMap((capability) => capability.items)
        : [],
    [activeNode],
  );
  const rootCauseIssues = useMemo(
    () => (activeNode ? extractRootCauseIssues(activeNode.capabilities) : []),
    [activeNode],
  );
  const serviceMap = useMemo(
    () => (activeNode ? buildRuntimeServiceMap(activeNode.reports) : new Map()),
    [activeNode],
  );
  const restartServices = useMemo(
    () => (activeNode ? listRestartRequiredServices(activeNode.reports) : []),
    [activeNode],
  );
  const enabledItemCount = useMemo(
    () => allItems.filter((item) => item.state !== "disabled").length,
    [allItems],
  );
  const disabledItemCount = allItems.length - enabledItemCount;
  const issueItemCount = useMemo(
    () =>
      allItems.filter(
        (item) =>
          runtimeStatusItemAttention(item.capabilityId, item.state) !== "none",
      ).length,
    [allItems],
  );
  const filteredCapabilities = useMemo(() => {
    if (!activeNode) return [];
    return activeNode.capabilities
      .map((capability) => {
        const items = capability.items.filter((item) => {
          if (capFilter === "issues") {
            return (
              runtimeStatusItemAttention(item.capabilityId, item.state) !==
              "none"
            );
          }
          if (capFilter === "enabled") return item.state !== "disabled";
          return true;
        });
        return { capability, items };
      })
      .filter((entry) => entry.items.length > 0);
  }, [activeNode, capFilter]);

  const copyAddress = useMemoizedFn(async (value: string) => {
    await copyRuntimeStatusText(value);
    setCopiedAddress(true);
    window.setTimeout(() => setCopiedAddress(false), 1400);
  });
  const handleNavigateRoute = useMemoizedFn((route: string) => {
    if (!embedded) setPanelOpen(false);
    navigate(route);
  });
  const handleOpenSettingsPage = useMemoizedFn(
    (page: "advanced" | "desktop" | "status") => {
      if (!embedded) setPanelOpen(false);
      openSettings(page);
    },
  );
  const handleInspectCapability = useMemoizedFn(
    (capabilityId: RuntimeStatusCapabilityId) => {
      setFocusedCapabilityId(capabilityId);
      setCapFilter("enabled");
      setActiveTab("capabilities");
    },
  );
  const handleSelectTab = useMemoizedFn(
    (tab: PanelTab, filter?: CapabilityFilter) => {
      if (filter) setCapFilter(filter);
      setActiveTab(tab);
    },
  );
  const handleFilterChange = useMemoizedFn((next: CapabilityFilter) => {
    setCapFilter(next);
    setFocusedCapabilityId(null);
  });

  const totalErrorCount = nodes.reduce(
    (sum, node) => sum + node.unhealthyCapabilityCount,
    0,
  );
  const totalWarningCount = nodes.reduce(
    (sum, node) => sum + node.warningCapabilityCount,
    0,
  );
  const overallBadge =
    totalErrorCount > 0
      ? {
          dot: "bg-red-500",
          label: `${totalErrorCount} 项异常${totalWarningCount > 0 ? ` · ${totalWarningCount} 项需关注` : ""}`,
          cls: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
        }
      : totalWarningCount > 0
        ? {
            dot: "bg-amber-500",
            label: `${totalWarningCount} 项需关注`,
            cls: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
          }
        : nodes.length > 0
          ? {
              dot: "bg-emerald-500",
              label: "运行正常",
              cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
            }
          : {
              dot: "bg-slate-400",
              label: "检查中",
              cls: "border-border bg-muted/60 text-muted-foreground",
            };

  const hasDesktopConfig = Boolean(
    window.electronAPI?.getLocalConfigurationStatus,
  );
  const awaitingLogin = activeNode
    ? activeNode.capabilities.some((capability) =>
        isAwaitingLogin(capability.items),
      )
    : false;
  const activeNodeTone = activeNode ? nodeStatusTone(activeNode) : null;
  const Title = embedded ? "h2" : SheetTitle;
  const Description = embedded ? "p" : SheetDescription;

  const content = (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        embedded && "rounded-xl border border-border/70 bg-card/40",
      )}
    >
      <SheetHeader
        className={cn(
          "shrink-0 space-y-3 border-b border-border/70",
          embedded ? "px-4 py-3.5" : "px-5 py-4 pr-14",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Title className="text-base font-semibold">运行状态</Title>
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                overallBadge.cls,
              )}
            >
              <span className={cn("h-1.5 w-1.5 rounded-full", overallBadge.dot)} />
              {overallBadge.label}
            </span>
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", refreshing && "animate-spin")}
            />
            {refreshing ? "检查中" : "重新检查"}
          </Button>
        </div>
        <Description className="sr-only">
          当前节点运行健康概览、能力服务状态与组件版本
        </Description>

        {activeNode ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/45 px-2.5 py-1.5">
            {nodes.length > 1 ? (
              <div
                className="flex flex-wrap items-center gap-1"
                role="tablist"
                aria-label="切换节点"
              >
                {nodes.map((node) => {
                  const selected = node.id === activeNode.id;
                  const tone = nodeStatusTone(node);
                  const nodeLabel = node.roles.includes("current")
                    ? "当前连接"
                    : "本机";
                  return (
                    <button
                      key={node.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition",
                        selected
                          ? "bg-background font-medium text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => {
                        setSelectedNodeId(node.id);
                        setFocusedCapabilityId(null);
                      }}
                    >
                      <span className={cn("h-1.5 w-1.5 rounded-full", tone.dot)} />
                      <span>{nodeLabel}</span>
                      {node.unhealthyCapabilityCount > 0 ? (
                        <span className="rounded-full bg-red-600 px-1.5 py-0 text-[10px] font-semibold text-white">
                          {node.unhealthyCapabilityCount}
                        </span>
                      ) : node.warningCapabilityCount > 0 ? (
                        <span className="rounded-full bg-amber-500 px-1.5 py-0 text-[10px] font-semibold text-white">
                          {node.warningCapabilityCount}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-medium text-foreground">
                  {activeNode.roles.includes("local") ? "本机节点" : "连接节点"}
                </span>
                {activeNode.roles.map((role) => (
                  <span
                    key={role}
                    className="rounded-full border border-border/80 bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground"
                  >
                    {role === "local" ? "本机" : "当前连接"}
                  </span>
                ))}
              </div>
            )}

            <button
              type="button"
              className="inline-flex max-w-full items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground transition hover:bg-background/80 hover:text-foreground"
              aria-label={`${activeNode.roles.includes("local") ? "复制本机" : "复制当前连接"}地址`}
              onClick={() => void copyAddress(activeNode.address)}
            >
              <span className="truncate">{activeNode.address}</span>
              {copiedAddress ? (
                <Check className="h-3 w-3 shrink-0 text-emerald-600" />
              ) : (
                <Copy className="h-3 w-3 shrink-0" />
              )}
            </button>
          </div>
        ) : null}

        <div
          className="grid grid-cols-3 gap-1 rounded-lg bg-muted/50 p-1"
          role="tablist"
          aria-label="运行状态视图"
        >
          {(
            [
              ["overview", "概览"],
              ["capabilities", "能力与服务"],
              ["versions", "版本与环境"],
            ] as const
          ).map(([tabId, label]) => (
            <button
              key={tabId}
              type="button"
              role="tab"
              aria-selected={activeTab === tabId}
              className={cn(
                "inline-flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium transition",
                activeTab === tabId
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setActiveTab(tabId)}
            >
              <span>{label}</span>
              {tabId === "overview" && rootCauseIssues.length > 0 ? (
                <span
                  className={cn(
                    "rounded-full px-1.5 py-0 text-[10px] font-semibold text-white",
                    activeNode && activeNode.unhealthyCapabilityCount > 0
                      ? "bg-red-600"
                      : "bg-amber-500",
                  )}
                >
                  {rootCauseIssues.length}
                </span>
              ) : null}
              {tabId === "versions" && restartServices.length > 0 ? (
                <span className="rounded-full bg-amber-500 px-1.5 py-0 text-[10px] font-semibold text-white">
                  {restartServices.length}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      </SheetHeader>

      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto",
          embedded ? "p-4" : "px-5 py-4",
        )}
      >
        {!activeNode ? (
          <p className="py-12 text-center text-sm text-muted-foreground">
            正在检查运行状态…
          </p>
        ) : (
          <article
            key={activeNode.id}
            className="space-y-3"
            data-runtime-status-node={activeNode.id}
          >
            {activeTab === "overview" ? (
              <RuntimeStatusOverviewTab
                awaitingLogin={awaitingLogin}
                rootCauseIssues={rootCauseIssues}
                enabledItemCount={enabledItemCount}
                disabledItemCount={disabledItemCount}
                restartServices={restartServices}
                activeNodeTone={activeNodeTone}
                embedded={embedded}
                triage={
                  activeNode.roles.includes("current") && triage.supported
                    ? triage
                    : undefined
                }
                onInspectCapability={handleInspectCapability}
                onNavigateRoute={handleNavigateRoute}
                onOpenTriageSettings={() => handleOpenSettingsPage("status")}
                onSelectTab={handleSelectTab}
              />
            ) : activeTab === "capabilities" ? (
              <RuntimeStatusCapabilitiesTab
                nodeId={activeNode.id}
                capFilter={capFilter}
                enabledItemCount={enabledItemCount}
                issueItemCount={issueItemCount}
                totalItemCount={allItems.length}
                filteredCapabilities={filteredCapabilities}
                serviceMap={serviceMap}
                focusedCapabilityId={focusedCapabilityId}
                onFilterChange={handleFilterChange}
                onNavigateRoute={handleNavigateRoute}
              />
            ) : (
              <RuntimeStatusVersionsTab
                activeNode={activeNode}
                allItems={allItems}
                restartServices={restartServices}
                embedded={embedded}
                hasDesktopConfig={hasDesktopConfig}
                onOpenSettingsPage={handleOpenSettingsPage}
              />
            )}
          </article>
        )}
      </div>

      {activeNode &&
      (!embedded ||
        (activeNode.roles.includes("local") &&
          window.electronAPI?.isElectron === true)) ? (
        <div
          className={cn(
            "shrink-0 space-y-2 border-t border-border/70 bg-muted/25",
            embedded ? "px-4 py-2.5" : "px-5 py-3",
          )}
        >
          {activeNode.roles.includes("local") ? (
            <LocalResourceFooter
              onOpenSystemMonitor={() => handleNavigateRoute("/system-monitor")}
            />
          ) : null}
          {!embedded ? (
            <div className="flex items-center justify-between gap-2 text-xs">
              <button
                type="button"
                className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
                onClick={() => handleOpenSettingsPage("advanced")}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                节点配置
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
                onClick={() => handleOpenSettingsPage("status")}
              >
                完整状态页
                <ChevronRight className="h-3 w-3" />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (embedded) return <section className="space-y-4">{content}</section>;

  return (
    <Sheet open={panelOpen} onOpenChange={setPanelOpen}>
      <SheetContent
        className="w-[min(92vw,36rem)] overflow-hidden p-0 sm:max-w-[36rem]"
        onOpenAutoFocus={() => {
          returnFocusRef.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
        }}
        onCloseAutoFocus={(event) => {
          const returnFocus = returnFocusRef.current;
          returnFocusRef.current = null;
          if (returnFocus?.isConnected) {
            event.preventDefault();
            returnFocus.focus({ preventScroll: true });
          }
        }}
      >
        {content}
      </SheetContent>
    </Sheet>
  );
}
