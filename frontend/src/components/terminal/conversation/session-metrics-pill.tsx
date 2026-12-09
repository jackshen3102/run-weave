import type { ConversationSessionMetrics } from "@runweave/shared/terminal/conversation";
import { useMemoizedFn } from "ahooks";
import { ArrowLeftRight, Gauge } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";

const CONTEXT_HANDOFF_THRESHOLD = 0.75;
const NEAR_FULL_CACHE_RATIO = 0.9999;
const cachePercentFormatter = new Intl.NumberFormat(undefined, {
  style: "percent",
  maximumFractionDigits: 2,
});

function formatCachePercent(ratio: number | null | undefined): string | null {
  if (ratio == null || !Number.isFinite(ratio) || ratio < 0 || ratio > 1) return null;
  if (ratio > NEAR_FULL_CACHE_RATIO && ratio < 1) {
    return `>${cachePercentFormatter.format(NEAR_FULL_CACHE_RATIO)}`;
  }
  return cachePercentFormatter.format(ratio);
}

export function formatCompactTokens(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens));
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

export function formatTurnElapsed(elapsedMs: number): string {
  if (elapsedMs < 1_000) return `${Math.round(elapsedMs)}ms`;
  if (elapsedMs < 60_000) return `${(elapsedMs / 1_000).toFixed(1)}s`;
  const mins = Math.floor(elapsedMs / 60_000);
  const secs = Math.round((elapsedMs % 60_000) / 1_000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function ConversationSessionMetricsPill({
  metrics,
  provider,
  threadId,
  targetLabel,
  onHandoff,
  onOpenRefresh,
  compact = false,
}: {
  metrics?: ConversationSessionMetrics | null;
  provider?: string;
  threadId?: string | null;
  targetLabel?: string | null;
  onHandoff?: () => void;
  onOpenRefresh?: () => void;
  compact?: boolean;
}) {
  const handleOpenChange = useMemoizedFn((open: boolean) => {
    if (open) onOpenRefresh?.();
  });
  if (!metrics) return null;
  const providerLabel = provider === "codex" ? "Codex" : "AGY";
  const cachePercent = formatCachePercent(metrics.cacheHitRatio);
  const hasAnyValue =
    metrics.latestContextTokens != null ||
    cachePercent !== null ||
    metrics.totalOutputTokens != null ||
    metrics.lastTurnElapsedMs != null;
  if (!hasAnyValue) return null;

  const contextRatio =
    metrics.latestContextTokens != null &&
    metrics.contextWindowLimit != null &&
    metrics.contextWindowLimit > 0
      ? metrics.latestContextTokens / metrics.contextWindowLimit
      : null;
  const contextPercent =
    contextRatio !== null ? Math.min(999, Math.round(contextRatio * 100)) : null;
  const nearLimit =
    contextRatio !== null && contextRatio >= CONTEXT_HANDOFF_THRESHOLD;
  const summaryParts: string[] = [];
  if (contextPercent !== null) {
    summaryParts.push(`${contextPercent}% ctx`);
  } else if (metrics.latestContextTokens != null) {
    summaryParts.push(`${formatCompactTokens(metrics.latestContextTokens)} ctx`);
  }
  if (cachePercent !== null) {
    summaryParts.push(`缓存 ${cachePercent}`);
  }
  if (!compact && metrics.lastTurnElapsedMs != null) {
    summaryParts.push(formatTurnElapsed(metrics.lastTurnElapsedMs));
  }
  if (summaryParts.length === 0 && metrics.totalOutputTokens != null) {
    summaryParts.push(`输出 ${formatCompactTokens(metrics.totalOutputTokens)}`);
  }
  if (summaryParts.length === 0) return null;

  const shortThreadId = threadId?.trim() ? threadId.trim().slice(0, 8) : null;
  const targetAnchor = [targetLabel?.trim() || null, shortThreadId]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      data-testid={
        compact ? `header-${provider}-session-metrics` : "conversation-session-metrics"
      }
      data-near-limit={nearLimit ? "true" : "false"}
      className="flex shrink-0 items-center gap-1.5"
    >
      <Popover onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="session-metrics-pill-trigger"
            title={`点击查看 ${providerLabel} 会话上下文与缓存明细`}
            className={[
              "inline-flex items-center gap-1.5 rounded-full border px-2 text-[11px] font-medium tabular-nums transition-colors",
              compact ? "h-6" : "h-6.5 py-0.5",
              nearLimit
                ? "border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
                : "border-slate-700/80 bg-slate-900/80 text-slate-300 hover:bg-slate-800 hover:text-slate-100",
            ].join(" ")}
          >
            <Gauge
              className={`h-3 w-3 shrink-0 ${nearLimit ? "text-amber-300" : "text-emerald-300"}`}
            />
            <span className="truncate">{summaryParts.join(" · ")}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="end"
          className="w-72 border-slate-700 bg-slate-950 p-3 text-xs text-slate-200 shadow-xl"
        >
          <div className="space-y-2">
            <div className="space-y-0.5 border-b border-slate-800 pb-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-100">{providerLabel} 会话指标</span>
                {metrics.model ? (
                  <code className="max-w-[150px] truncate text-[10px] text-slate-400">
                    {metrics.model}
                  </code>
                ) : null}
              </div>
              {targetAnchor ? (
                <p
                  data-testid="session-metrics-target-anchor"
                  title={threadId ?? undefined}
                  className="truncate font-mono text-[10px] text-slate-400"
                >
                  {targetAnchor}
                </p>
              ) : null}
            </div>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 tabular-nums">
              {metrics.latestContextTokens != null ? (
                <>
                  <dt className="text-slate-400">Context 占用</dt>
                  <dd className="text-right font-medium text-slate-100">
                    {metrics.latestContextTokens.toLocaleString()}
                    {metrics.contextWindowLimit
                      ? ` / ${metrics.contextWindowLimit.toLocaleString()} (${contextPercent}%)`
                      : " tokens"}
                  </dd>
                </>
              ) : null}
              {cachePercent !== null ? (
                <>
                  <dt className="text-slate-400">缓存命中率</dt>
                  <dd className="text-right font-medium text-emerald-300">
                    {cachePercent}
                  </dd>
                </>
              ) : null}
              {metrics.totalOutputTokens != null ? (
                <>
                  <dt className="text-slate-400">累计输出 Token</dt>
                  <dd className="text-right font-medium text-slate-100">
                    {metrics.totalOutputTokens.toLocaleString()}
                  </dd>
                </>
              ) : null}
              {metrics.lastTurnElapsedMs != null ? (
                <>
                  <dt className="text-slate-400">最近轮次耗时</dt>
                  <dd className="text-right font-medium text-slate-100">
                    {formatTurnElapsed(metrics.lastTurnElapsedMs)}
                  </dd>
                </>
              ) : null}
            </dl>
            {nearLimit ? (
              <div className="rounded-md border border-amber-500/35 bg-amber-500/10 p-2 text-[11px] text-amber-200">
                <p>上下文已达 {contextPercent}%，建议发起上下文交接以保持干净上下文。</p>
                {onHandoff ? (
                  <button
                    type="button"
                    onClick={onHandoff}
                    className="mt-1.5 inline-flex items-center gap-1 rounded bg-amber-500/20 px-2 py-0.5 font-medium text-amber-100 hover:bg-amber-500/30"
                  >
                    <ArrowLeftRight className="h-3 w-3" />
                    立即发起上下文交接
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </PopoverContent>
      </Popover>
      {nearLimit && onHandoff ? (
        <button
          type="button"
          data-testid="conversation-context-handoff-cta"
          onClick={onHandoff}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-amber-500/50 bg-amber-500/20 px-2 text-[11px] font-medium text-amber-100 transition-colors hover:bg-amber-500/30"
        >
          <ArrowLeftRight className="h-3 w-3" />
          上下文交接
        </button>
      ) : null}
    </div>
  );
}
