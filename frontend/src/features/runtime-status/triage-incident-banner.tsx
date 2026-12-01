import { Bot, ChevronRight, Clock, ShieldAlert } from "lucide-react";
import type {
  RuntimeStatusTriageIncident,
  RuntimeStatusTriageSnapshot,
} from "@runweave/shared/runtime-status-triage";
import { backgroundRunPath } from "../scheduled-tasks/run-details-path";
import type { RuntimeStatusTriageController } from "./use-runtime-status-triage";

function formatMinutes(ms: number): string {
  const mins = Math.max(1, Math.ceil(ms / 60_000));
  return `${mins} 分钟`;
}

function formatClock(ts: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(ts);
}

export function TriagePolicyStrip({
  snapshot,
  embedded,
  onOpenSettings,
}: {
  snapshot: RuntimeStatusTriageSnapshot;
  embedded: boolean;
  onOpenSettings: () => void;
}) {
  const graceMin = Math.round(snapshot.policy.gracePeriodSeconds / 60);
  const summary =
    snapshot.readiness === "ready"
      ? `已开启（${snapshot.policy.mode === "safe-remediate" ? "分级自动修复" : "仅只读排查"} · ${graceMin}m 宽限 · 今日 ${snapshot.quota.usedInLast24Hours}/${snapshot.quota.limitPer24Hours} 次）`
      : snapshot.readiness === "disabled"
        ? "未开启（可在设置页启用 10 分钟自动排查）"
        : snapshot.readinessMessage ?? "当前未就绪";

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/30 px-3 py-2 text-xs"
      data-runtime-triage-readiness={snapshot.readiness}
    >
      <span className="inline-flex min-w-0 items-center gap-1.5 text-muted-foreground">
        <Bot className="h-3.5 w-3.5 shrink-0 text-foreground/80" />
        <span className="truncate">
          <strong className="font-medium text-foreground">AI 自动排查：</strong>
          {summary}
        </span>
      </span>
      {!embedded ? (
        <button
          type="button"
          className="shrink-0 text-[11px] font-medium text-foreground/80 underline underline-offset-2 hover:text-foreground"
          onClick={onOpenSettings}
        >
          设置
        </button>
      ) : null}
    </div>
  );
}

export function TriageIncidentInlineBox({
  incident,
  now,
  readinessReady,
  busy,
  onTrigger,
  onSnooze,
  onUnsnooze,
  onDismiss,
  onNavigateRoute,
}: {
  incident: RuntimeStatusTriageIncident;
  now: number;
  readinessReady: boolean;
  busy: boolean;
  onTrigger: (id: string) => void;
  onSnooze: (id: string, mode: "1h" | "until-recovered") => void;
  onUnsnooze: (id: string) => void;
  onDismiss: (id: string) => void;
  onNavigateRoute: (route: string) => void;
}) {
  if (incident.state === "observing") {
    const totalMs = Math.max(
      1_000,
      incident.graceDeadlineAt - incident.firstUnhealthyAt,
    );
    const elapsedMs = Math.max(0, now - incident.firstUnhealthyAt);
    const remainingMs = Math.max(0, incident.graceDeadlineAt - now);
    const pct = Math.min(100, Math.round((elapsedMs / totalMs) * 100));

    return (
      <div
        className="mt-2.5 space-y-2 rounded-lg border border-border/60 bg-background/80 p-2.5 text-xs"
        data-runtime-triage-incident={incident.id}
        data-runtime-triage-state={incident.state}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Clock className="h-3.5 w-3.5 shrink-0" />
            {incident.pendingReason === "concurrency_busy"
              ? "等待当前排查任务完成后自动接续"
              : incident.pendingReason === "rate_limited"
                ? "已达 24 小时自动排查上限"
                : remainingMs > 0
                  ? `${formatMinutes(remainingMs)}后 AI 自动排查`
                  : "即将自动拉起 AI 排查"}
          </span>
          <div className="flex items-center gap-1.5">
            {readinessReady ? (
              <button
                type="button"
                disabled={busy}
                className="rounded-md bg-foreground px-2 py-1 text-[11px] font-medium text-background transition hover:opacity-90 disabled:opacity-50"
                onClick={() => onTrigger(incident.id)}
              >
                立即排查
              </button>
            ) : null}
            <button
              type="button"
              disabled={busy}
              className="rounded-md border border-border/80 bg-background px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
              onClick={() => onSnooze(incident.id, "1h")}
            >
              暂停 1h
            </button>
          </div>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-blue-500 transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
      </div>
    );
  }

  if (incident.state === "snoozed") {
    const label = incident.snoozeUntilRecovered
      ? "已暂停自动排查（直至恢复）"
      : incident.snoozedUntil
        ? `已暂停自动排查（至 ${formatClock(incident.snoozedUntil)}）`
        : "已暂停自动排查";
    return (
      <div
        className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/80 p-2.5 text-xs"
        data-runtime-triage-incident={incident.id}
        data-runtime-triage-state={incident.state}
      >
        <span className="text-muted-foreground">{label}</span>
        <button
          type="button"
          disabled={busy}
          className="rounded-md border border-border/80 bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
          onClick={() => onUnsnooze(incident.id)}
        >
          恢复自动排查
        </button>
      </div>
    );
  }

  if (incident.state === "triaging") {
    const runId = incident.activeRunId ?? incident.lastRunId;
    return (
      <div
        className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-blue-500/35 bg-blue-500/[0.06] p-2.5 text-xs"
        data-runtime-triage-incident={incident.id}
        data-runtime-triage-state={incident.state}
      >
        <span className="inline-flex items-center gap-1.5 font-medium text-blue-700 dark:text-blue-300">
          <span className="h-2 w-2 animate-pulse rounded-full bg-blue-500" />
          AI 正在后台排查并验证恢复…
        </span>
        {runId ? (
          <button
            type="button"
            className="inline-flex items-center gap-0.5 font-medium text-blue-700 hover:underline dark:text-blue-300"
            onClick={() => onNavigateRoute(backgroundRunPath(runId))}
          >
            查看实时进展
            <ChevronRight className="h-3 w-3" />
          </button>
        ) : null}
      </div>
    );
  }

  if (incident.state === "awaiting_confirmation") {
    return (
      <div
        className="mt-2.5 space-y-2 rounded-lg border border-amber-500/50 bg-amber-500/[0.08] p-2.5 text-xs"
        data-runtime-triage-incident={incident.id}
        data-runtime-triage-state={incident.state}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-200">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            AI 触发安全红线，等待人工确认
          </span>
          {incident.lastRunId ? (
            <button
              type="button"
              className="rounded-md bg-amber-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
              onClick={() =>
                onNavigateRoute(backgroundRunPath(incident.lastRunId!))
              }
            >
              查看并允许继续 →
            </button>
          ) : null}
        </div>
        {incident.confirmation ? (
          <p className="rounded border-l-2 border-amber-500 bg-background/80 px-2.5 py-1.5 text-[11px] text-foreground">
            {incident.confirmation}
          </p>
        ) : null}
      </div>
    );
  }

  if (incident.state === "cooldown") {
    return (
      <div
        className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/80 p-2.5 text-xs"
        data-runtime-triage-incident={incident.id}
        data-runtime-triage-state={incident.state}
      >
        <span className="text-muted-foreground">
          已尝试 {incident.attempts}/{incident.maxAttempts} 次，冷却中
          {incident.nextEligibleAt
            ? `（下次 ${formatClock(incident.nextEligibleAt)}）`
            : ""}
        </span>
        <div className="flex items-center gap-2">
          {incident.lastRunId ? (
            <button
              type="button"
              className="text-[11px] text-muted-foreground underline hover:text-foreground"
              onClick={() =>
                onNavigateRoute(backgroundRunPath(incident.lastRunId!))
              }
            >
              上次报告
            </button>
          ) : null}
          {readinessReady ? (
            <button
              type="button"
              disabled={busy}
              className="rounded-md border border-border/80 bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
              onClick={() => onTrigger(incident.id)}
            >
              立即重试
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  if (incident.state === "escalated") {
    return (
      <div
        className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/40 bg-red-500/[0.06] p-2.5 text-xs"
        data-runtime-triage-incident={incident.id}
        data-runtime-triage-state={incident.state}
      >
        <span className="font-medium text-red-700 dark:text-red-300">
          已尝试 {incident.attempts}/{incident.maxAttempts} 次仍未恢复，请人工介入
        </span>
        <div className="flex items-center gap-2">
          {incident.lastRunId ? (
            <button
              type="button"
              className="inline-flex items-center gap-0.5 font-medium text-red-700 hover:underline dark:text-red-300"
              onClick={() =>
                onNavigateRoute(backgroundRunPath(incident.lastRunId!))
              }
            >
              诊断报告
              <ChevronRight className="h-3 w-3" />
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            className="text-[11px] text-muted-foreground hover:text-foreground"
            onClick={() => onDismiss(incident.id)}
          >
            归档
          </button>
        </div>
      </div>
    );
  }

  return null;
}

export function TriageRecentResolvedList({
  triage,
  onNavigateRoute,
}: {
  triage: RuntimeStatusTriageController;
  onNavigateRoute: (route: string) => void;
}) {
  const resolved =
    triage.snapshot?.incidents
      .filter((item) => item.state === "resolved" && item.lastRunId)
      .slice(0, 3) ?? [];
  if (resolved.length === 0) return null;

  return (
    <div className="rounded-xl border border-border/70 bg-card/40 p-3">
      <p className="text-xs font-medium text-muted-foreground">
        最近 AI 自动处理记录
      </p>
      <div className="mt-2 divide-y divide-border/50">
        {resolved.map((item) => (
          <div
            key={item.id}
            className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0 text-xs"
          >
            <div className="min-w-0">
              <p className="truncate font-medium text-foreground">
                {item.resolvedAt ? `${formatClock(item.resolvedAt)} ` : ""}
                {item.label}
              </p>
              {item.lastRunSummary ? (
                <p className="truncate text-[11px] text-muted-foreground">
                  {item.lastRunSummary}
                </p>
              ) : null}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {item.lastRunId ? (
                <button
                  type="button"
                  className="text-[11px] font-medium text-foreground/80 hover:underline"
                  onClick={() =>
                    onNavigateRoute(backgroundRunPath(item.lastRunId!))
                  }
                >
                  报告
                </button>
              ) : null}
              <button
                type="button"
                disabled={triage.busyIncidentId === item.id}
                className="text-[11px] text-muted-foreground hover:text-foreground"
                onClick={() => void triage.dismiss(item.id)}
              >
                归档
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
