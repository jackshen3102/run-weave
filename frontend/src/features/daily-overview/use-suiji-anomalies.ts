import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import type { TriggerDailyAiAnalysisRequest } from "@runweave/shared/daily-overview";
import type { WorkFactPage } from "@runweave/shared/suiji";
import { useSuijiConnection } from "../suiji/connection-provider";

export interface SuijiAnomalyItem {
  id: string;
  badge: string;
  title: string;
  description: string;
}

export interface SuijiAnomaliesResult {
  state: "loading" | "disconnected" | "ready" | "error";
  errorMessage: string | null;
  anomalies: SuijiAnomalyItem[];
  completeWorkDayCount: number;
  healthyBrowseConnectionCount: number;
  digestForAi?: TriggerDailyAiAnalysisRequest["suijiDailyDigest"];
  refetch: () => void;
}

interface BrowseConnectionItem {
  id: string;
  provider: string;
  state: "active" | "disabled";
  lastSuccessAt: string | null;
  latestCoverage?: {
    state?: string;
    errors?: string[];
  } | null;
}

interface BrowseConnectionsResponse {
  connections?: BrowseConnectionItem[];
}

interface BrowseEntriesResponse {
  dayCounts?: { date: string; count: number }[];
}

const STALE_CONNECTION_MS = 36 * 3_600_000;
const NON_FATAL_BROWSE_COVERAGE_CODES = new Set([
  "observed-only",
  "CONTENT_FORBIDDEN",
  "CONTENT_NOT_FOUND",
  "CONTENT_EMPTY_CONTENT",
  "TRANSCRIPT_UNAVAILABLE",
  "BUDGET_LIMITED",
  "MYACTIVITY_TIMESTAMPS_UNAVAILABLE",
  "YTDLP_METADATA_UNAVAILABLE",
]);

function shanghaiDateOffset(daysOffset: number): string {
  const target = new Date(Date.now() + daysOffset * 86_400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(target);
}

export function useSuijiAnomalies(): SuijiAnomaliesResult {
  const suiji = useSuijiConnection();

  useEffect(() => {
    void suiji.ensure();
  }, [suiji]);

  const client = suiji.connection?.client;
  const endpointKey = client?.endpoint ?? "none";

  const query = useQuery({
    queryKey: ["daily-overview", "suiji-anomalies", endpointKey],
    enabled: Boolean(client && client.active),
    staleTime: 30_000,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      if (!client) throw new Error("未连接随记");
      const fromDate = shanghaiDateOffset(-7);
      const yesterdayDate = shanghaiDateOffset(-1);
      const todayDate = shanghaiDateOffset(0);

      const [workRes, connRes, entriesRes] = await Promise.all([
        client
          .request<Pick<WorkFactPage, "days">>(
            `/api/suiji/v1/work-facts?from=${fromDate}&to=${yesterdayDate}&limit=1`,
            "GET",
            undefined,
            undefined,
            signal,
          )
          .catch(() => ({ days: [] })),
        client
          .request<BrowseConnectionsResponse>(
            "/api/suiji/v1/browse/connections",
            "GET",
            undefined,
            undefined,
            signal,
          )
          .catch(() => ({ connections: [] })),
        client
          .request<BrowseEntriesResponse>(
            `/api/suiji/v1/browse/entries?from=${fromDate}&to=${todayDate}&limit=1`,
            "GET",
            undefined,
            undefined,
            signal,
          )
          .catch(() => ({ dayCounts: [] })),
      ]);

      const days = (workRes.days ?? []).map(({ date, count, coverage, currentCoverage }) => ({
        date, count, coverage: currentCoverage ?? coverage,
      }));
      let completeWorkDayCount = 0;
      const partialDays: string[] = [];
      for (const d of days) {
        if (d.coverage === "complete") {
          completeWorkDayCount += 1;
        } else if (d.coverage === "partial") {
          partialDays.push(d.date);
        }
      }

      const anomalies: SuijiAnomalyItem[] = [];
      if (partialDays.length > 0) {
        anomalies.push({
          id: `suiji-work-partial-${partialDays[0]}`,
          badge: "随记覆盖缺报",
          title: `近 7 日工作事实存在 ${partialDays.length} 天覆盖不完整（${partialDays.slice(0, 3).join("、")}）`,
          description: `其余 ${completeWorkDayCount} 天工作事实均为完整覆盖并已静默隐藏；缺报日通常因部分采集来源未提交回执导致。`,
        });
      }

      const activeConns = (connRes.connections ?? []).filter(
        (c) => c.state === "active",
      );
      let healthyBrowseConnectionCount = 0;
      const now = Date.now();

      for (const conn of activeConns) {
        const rawErrors = (conn.latestCoverage?.errors ?? []).filter(
          (e) => !NON_FATAL_BROWSE_COVERAGE_CODES.has(e),
        );
        const lastMs = conn.lastSuccessAt
          ? Date.parse(conn.lastSuccessAt)
          : NaN;
        const stale =
          !Number.isFinite(lastMs) || now - lastMs > STALE_CONNECTION_MS;

        if (rawErrors.length > 0 || stale) {
          anomalies.push({
            id: `suiji-browse-${conn.id}`,
            badge: "随记浏览采集异常",
            title: `${conn.provider} 采集连接${rawErrors.length > 0 ? "报告错误" : "超过 36 小时未成功同步"}`,
            description:
              rawErrors.length > 0
                ? `最近错误：${rawErrors.slice(0, 2).join("；")}`
                : conn.lastSuccessAt
                  ? `最近成功同步时间：${new Date(conn.lastSuccessAt).toLocaleString()}`
                  : "尚未产生成功同步记录",
          });
        } else {
          healthyBrowseConnectionCount += 1;
        }
      }

      const dayCounts = entriesRes.dayCounts ?? [];
      const priorCounts = dayCounts.filter((d) => d.date < todayDate);
      const todayEntry = dayCounts.find((d) => d.date === todayDate);
      const avg7d =
        priorCounts.length > 0
          ? Number(
              (
                priorCounts.reduce((sum, item) => sum + item.count, 0) /
                priorCounts.length
              ).toFixed(1),
            )
          : 0;

      const digestForAi: TriggerDailyAiAnalysisRequest["suijiDailyDigest"] = {
        workDays: days.slice(0, 14),
        browseDayCounts: [
          {
            provider: "all-browse",
            todayCount: todayEntry?.count ?? 0,
            avg7dCount: avg7d,
            errorCount: anomalies.filter((a) =>
              a.id.startsWith("suiji-browse-"),
            ).length,
          },
        ],
      };

      return {
        anomalies,
        completeWorkDayCount,
        healthyBrowseConnectionCount,
        digestForAi,
      };
    },
  });

  if (suiji.busy && !client) {
    return {
      state: "loading",
      errorMessage: null,
      anomalies: [],
      completeWorkDayCount: 0,
      healthyBrowseConnectionCount: 0,
      refetch: () => void query.refetch(),
    };
  }

  if (!client || !client.active) {
    return {
      state: "disconnected",
      errorMessage: null,
      anomalies: [],
      completeWorkDayCount: 0,
      healthyBrowseConnectionCount: 0,
      refetch: () => void suiji.ensure(),
    };
  }

  if (query.isError) {
    return {
      state: "error",
      errorMessage:
        query.error instanceof Error
          ? query.error.message
          : "读取随记异常摘要失败",
      anomalies: [],
      completeWorkDayCount: 0,
      healthyBrowseConnectionCount: 0,
      refetch: () => void query.refetch(),
    };
  }

  return {
    state: query.data ? "ready" : "loading",
    errorMessage: null,
    anomalies: query.data?.anomalies ?? [],
    completeWorkDayCount: query.data?.completeWorkDayCount ?? 0,
    healthyBrowseConnectionCount: query.data?.healthyBrowseConnectionCount ?? 0,
    digestForAi: query.data?.digestForAi,
    refetch: () => void query.refetch(),
  };
}
