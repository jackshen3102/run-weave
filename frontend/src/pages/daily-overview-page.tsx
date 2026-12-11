import { useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router-dom";
import { useMemoizedFn } from "ahooks";
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type {
  DailyAiAnomalyItem,
  DailyOpenQualityIssue,
  DailyOverviewResponse,
  DailyOverviewWindowHours,
} from "@runweave/shared/daily-overview";
import { Button } from "../components/ui/button";
import { ConnectionSwitcher } from "../components/connection-switcher";
import type { ConnectionConfig } from "../features/connection/types";
import { buildConnectionQueryScope } from "../features/query/connection-query-provider";
import { useSuijiDrawer } from "../features/suiji/drawer-state";
import {
  AbnormalTasksSection,
  AiAnomaliesSection,
  HarnessAnomaliesSection,
  OtherAnomaliesSection,
} from "../features/daily-overview/overview-sections";
import { EvolutionLoopSection } from "../features/daily-overview/evolution-loop-section";
import { QualityHandoffDialog } from "../features/daily-overview/quality-handoff-dialog";
import { useSuijiAnomalies } from "../features/daily-overview/use-suiji-anomalies";
import {
  fetchDailyOverview,
  triggerDailyOverviewAiAnalysis,
} from "../services/daily-overview";

export interface DailyOverviewPageProps {
  embedded?: boolean;
  apiBase: string;
  token: string;
  activeConnectionId: string | null;
  activeConnectionGeneration?: number;
  connectionName?: string;
  connections: ConnectionConfig[];
  onSelectConnection?: (id: string) => void;
  onOpenConnectionManager?: () => void;
}

function formatTimeShort(iso: string | null): string {
  if (!iso) return "尚未生成";
  const d = new Date(iso);
  if (!Number.isFinite(d.valueOf())) return "—";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function DailyOverviewPage(props: DailyOverviewPageProps) {
  const scope = buildConnectionQueryScope({
    apiBase: props.apiBase,
    connectionId: props.activeConnectionId,
    generation: props.activeConnectionGeneration,
  });
  return <DailyOverviewContent key={scope} scope={scope} {...props} />;
}

function DailyOverviewContent(
  props: DailyOverviewPageProps & { scope: string },
) {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const online = useSyncExternalStore(
    (notify) => onlineManager.subscribe(notify),
    () => onlineManager.isOnline(),
  );

  const [windowHours, setWindowHours] = useState<DailyOverviewWindowHours>(24);
  const [expandedTaskIds, setExpandedTaskIds] = useState<Record<string, boolean>>({});
  const [handoffIssue, setHandoffIssue] = useState<DailyOpenQualityIssue | null>(null);
  const [analyzingTrigger, setAnalyzingTrigger] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const suiji = useSuijiAnomalies();

  const overviewQuery = useQuery<DailyOverviewResponse>({
    queryKey: ["daily-overview", props.scope, windowHours],
    enabled: Boolean(props.token && online),
    refetchInterval: (query) => {
      if (!online) return false;
      return query.state.data?.aiAnalysis.status === "running" ? 2_500 : 30_000;
    },
    queryFn: ({ signal }) =>
      fetchDailyOverview(props.apiBase, props.token, windowHours, signal),
  });

  const data = overviewQuery.data;
  const aiRunning = analyzingTrigger || data?.aiAnalysis.status === "running";

  const handleRefresh = useMemoizedFn(() => {
    setActionError(null);
    void overviewQuery.refetch();
    suiji.refetch();
  });

  const handleRerunAi = useMemoizedFn(async () => {
    if (aiRunning) return;
    setAnalyzingTrigger(true);
    setActionError(null);
    try {
      const snapshot = await triggerDailyOverviewAiAnalysis(
        props.apiBase,
        props.token,
        {
          windowHours,
          ...(suiji.digestForAi ? { suijiDailyDigest: suiji.digestForAi } : {}),
        },
      );
      queryClient.setQueryData(
        ["daily-overview", props.scope, windowHours],
        (prev: typeof data) => (prev ? { ...prev, aiAnalysis: snapshot } : prev),
      );
      void overviewQuery.refetch();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "触发 AI 分析失败，请稍后重试",
      );
    } finally {
      setAnalyzingTrigger(false);
    }
  });

  const toggleTaskExpand = useMemoizedFn((taskId: string) => {
    setExpandedTaskIds((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  });

  const openTaskDetail = useMemoizedFn((taskId: string, runId: string) => {
    navigate(
      `/scheduled-tasks/${encodeURIComponent(taskId)}?run=${encodeURIComponent(runId)}`,
      { state: location.state },
    );
  });

  const openSuijiDrawer = useMemoizedFn(() => {
    useSuijiDrawer.getState().setOpen(true);
  });

  const handleAiTargetAction = useMemoizedFn((item: DailyAiAnomalyItem) => {
    if (item.target.kind === "scheduled-task" && item.target.taskId) {
      const runQuery = item.target.runId
        ? `?run=${encodeURIComponent(item.target.runId)}`
        : "";
      navigate(
        `/scheduled-tasks/${encodeURIComponent(item.target.taskId)}${runQuery}`,
        { state: location.state },
      );
      return;
    }
    if (item.target.kind === "quality-issue" && item.target.issueId) {
      const matched = data?.qualityAnomalies.openIssues.find(
        (q) => q.issueId === item.target.issueId,
      );
      if (matched) {
        setHandoffIssue(matched);
        return;
      }
    }
    if (item.target.kind === "suiji-drawer") {
      openSuijiDrawer();
    }
  });

  const totalAnomalyCount = data
    ? data.aiAnalysis.anomalies.length +
      data.abnormalTasks.length +
      data.qualityAnomalies.openIssues.length +
      (data.qualityAnomalies.overdueObservingCount ?? 0) +
      (data.harnessAnomalies ? Math.max(1, data.harnessAnomalies.items.length) : 0) +
      (data.evolutionLoop
        ? data.evolutionLoop.cooledDownAlerts.length +
          (data.evolutionLoop.frozenBadCommit ? 1 : 0)
        : 0) +
      (data.qualityAnomalies.storageFull ? 1 : 0) +
      suiji.anomalies.length
    : 0;
  const aiDegraded = Boolean(
    data &&
      (data.aiAnalysis.status === "failed" ||
        data.aiAnalysis.status === "unavailable"),
  );

  const filteredParts: string[] = [];
  if (data) {
    filteredParts.push(
      `${data.filteredNormalCounts.succeededTaskCount} 项成功定时任务`,
    );
    if (suiji.state === "ready") {
      filteredParts.push(`${suiji.completeWorkDayCount} 天完整工作覆盖`);
      filteredParts.push(`${suiji.healthyBrowseConnectionCount} 路正常采集连接`);
    } else if (suiji.state === "disconnected") {
      filteredParts.push("随记账户未连接");
    }
    filteredParts.push(
      `${data.filteredNormalCounts.closedOrObservingQualityCount} 项已闭环/观察中质量记录`,
    );
  }

  return (
    <div
      data-testid="daily-overview-page"
      className={
        props.embedded
          ? "flex h-full min-h-0 flex-col overflow-y-auto bg-slate-950 text-slate-100"
          : "flex h-dvh min-h-0 flex-col overflow-y-auto bg-slate-950 text-slate-100 dark"
      }
    >
      <div className="mx-auto w-full max-w-5xl space-y-4 p-4 sm:p-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-lg font-semibold text-slate-50">每日大盘</h1>
              {props.onSelectConnection && props.onOpenConnectionManager ? (
                <ConnectionSwitcher
                  connections={props.connections}
                  activeConnectionId={props.activeConnectionId}
                  activeConnectionName={props.connectionName}
                  onSelectConnection={props.onSelectConnection}
                  onOpenConnectionManager={props.onOpenConnectionManager}
                />
              ) : props.connectionName ? (
                <span className="rounded-md border border-slate-800 bg-slate-900 px-2 py-0.5 text-xs text-slate-300">
                  {props.connectionName}
                </span>
              ) : null}
            </div>
            <p className="text-xs text-slate-400">
              统计窗口：{windowHours === 24 ? "过去 24 小时" : "过去 7 天"} ·
              仅展示需人工关注的异常项（正常项自动静默过滤）
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="统计时间窗口"
              className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5"
            >
              <button
                type="button"
                data-testid="window-24h"
                onClick={() => setWindowHours(24)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  windowHours === 24
                    ? "bg-sky-500/20 text-sky-200"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                近 24 小时
              </button>
              <button
                type="button"
                data-testid="window-7d"
                onClick={() => setWindowHours(168)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  windowHours === 168
                    ? "bg-sky-500/20 text-sky-200"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                近 7 天
              </button>
            </div>

            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="rerun-ai-btn"
              disabled={aiRunning || !online}
              onClick={() => void handleRerunAi()}
              className="gap-1.5 border-violet-500/40 bg-violet-500/10 text-violet-200 hover:bg-violet-500/20"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {aiRunning ? "AI 分析中…" : "重新 AI 分析"}
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="refresh-overview-btn"
              onClick={handleRefresh}
              className="gap-1.5 border-slate-700 bg-slate-900 text-slate-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              刷新
            </Button>
          </div>
        </header>

        {actionError ? (
          <div
            role="alert"
            className="rounded-lg border border-rose-500/40 bg-rose-950/40 px-4 py-2.5 text-sm text-rose-200"
          >
            {actionError}
          </div>
        ) : null}

        {overviewQuery.isLoading ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 text-sm text-slate-400">
            正在读取当前电脑异常快照…
          </div>
        ) : overviewQuery.isError ? (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-5 text-sm text-rose-200"
          >
            读取每日大盘失败：
            {overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : "请求异常"}
          </div>
        ) : data ? (
          <>
            <section
              data-testid="daily-overview-hero"
              className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 ${
                totalAnomalyCount > 0
                  ? "border-rose-500/40 bg-rose-950/20"
                  : aiDegraded
                    ? "border-amber-500/40 bg-amber-950/20"
                    : "border-emerald-500/35 bg-emerald-950/20"
              }`}
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-base font-semibold text-slate-50">
                  {totalAnomalyCount > 0 ? (
                    <>
                      <AlertTriangle className="h-5 w-5 text-amber-400" />
                      <span>当前共 {totalAnomalyCount} 项异常需要关注</span>
                    </>
                  ) : aiDegraded ? (
                    <>
                      <AlertTriangle className="h-5 w-5 text-amber-400" />
                      <span>
                        未发现明确异常，但 AI 巡检
                        {data.aiAnalysis.status === "unavailable"
                          ? "不可用"
                          : "失败"}
                      </span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                      <span>今日无异常需要处理</span>
                    </>
                  )}
                </div>
                <p
                  data-testid="filtered-normal-proof"
                  className="text-xs text-slate-400"
                >
                  已静默过滤正常项：{filteredParts.join(" · ")}
                </p>
              </div>

              <span
                data-testid="ai-status-badge"
                className={`rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  aiDegraded
                    ? "border-amber-400/40 bg-amber-500/15 text-amber-200"
                    : "border-violet-400/35 bg-violet-500/15 text-violet-200"
                }`}
              >
                {data.aiAnalysis.status === "running"
                  ? "AI 正在比对 7 日基线…"
                  : data.aiAnalysis.status === "unavailable"
                    ? "AI 巡检不可用"
                    : data.aiAnalysis.status === "failed"
                      ? data.aiAnalysis.generatedAt
                        ? `AI 巡检失败 ${formatTimeShort(data.aiAnalysis.generatedAt)}`
                        : "AI 巡检失败"
                      : data.aiAnalysis.generatedAt
                        ? `AI 巡检 ${formatTimeShort(data.aiAnalysis.generatedAt)}`
                        : "AI 尚未巡检"}
              </span>
            </section>

            {suiji.state === "disconnected" ? (
              <div
                data-testid="suiji-disconnected-hint"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/70 px-4 py-3 text-xs text-slate-300"
              >
                <span>
                  未登录随记账户：本机定时任务与质量异常已正常展示，连接随记账户后可自动合并工作事实缺报与浏览采集连接异常。
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => navigate("/settings/suiji")}
                  className="h-7 border-slate-700 bg-slate-900 text-xs"
                >
                  前往连接随记
                </Button>
              </div>
            ) : suiji.state === "error" ? (
              <div className="rounded-xl border border-amber-500/30 bg-amber-950/20 px-4 py-2.5 text-xs text-amber-200">
                随记只读摘要暂不可用：{suiji.errorMessage}
              </div>
            ) : null}

            {totalAnomalyCount === 0 && !aiDegraded ? (
              <section
                data-testid="zero-anomaly-banner"
                className="rounded-xl border border-emerald-500/30 bg-emerald-950/15 p-8 text-center"
              >
                <p className="text-base font-semibold text-emerald-200">
                  全部指标与任务运行正常
                </p>
                <p className="mt-1.5 text-sm text-emerald-100/80">
                  {data.aiAnalysis.headline ??
                    "所有启用定时任务、质量巡检记录及已连接采集源均无待处理异常，正常流水项已自动隐藏。"}
                </p>
              </section>
            ) : null}

            {data.evolutionLoop ? (
              <EvolutionLoopSection evolution={data.evolutionLoop} />
            ) : null}

            <AiAnomaliesSection
              aiAnalysis={data.aiAnalysis}
              onAction={handleAiTargetAction}
            />

            <AbnormalTasksSection
              tasks={data.abnormalTasks}
              succeededTaskCount={data.filteredNormalCounts.succeededTaskCount}
              expandedTaskIds={expandedTaskIds}
              onToggleExpand={toggleTaskExpand}
              onOpenTask={openTaskDetail}
            />

            {data.harnessAnomalies && <HarnessAnomaliesSection anomalies={data.harnessAnomalies} />}

            <OtherAnomaliesSection
              overdueObservingCount={data.qualityAnomalies.overdueObservingCount ?? 0}
              overdueObservingClosableCount={data.qualityAnomalies.overdueObservingClosableCount}
              overdueObservingRecurringCount={data.qualityAnomalies.overdueObservingRecurringCount}
              storageFull={data.qualityAnomalies.storageFull}
              suijiAnomalies={suiji.anomalies}
              openQualityIssues={data.qualityAnomalies.openIssues}
              onOpenSuiji={openSuijiDrawer}
              onHandoffQualityIssue={setHandoffIssue}
            />
          </>
        ) : null}
      </div>

      <QualityHandoffDialog
        apiBase={props.apiBase}
        token={props.token}
        issue={handoffIssue}
        onClose={() => setHandoffIssue(null)}
        onDelivered={(terminalSessionId) => {
          setHandoffIssue(null);
          navigate(`/terminal/${encodeURIComponent(terminalSessionId)}`);
        }}
      />
    </div>
  );
}
