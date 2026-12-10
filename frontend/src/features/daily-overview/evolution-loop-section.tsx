import {
  Activity,
  AlertOctagon,
  ExternalLink,
  GitMerge,
  Rocket,
  ShieldAlert,
} from "lucide-react";
import type {
  DailyEvolutionLoopOverview,
  DailyEvolutionNorthStarTrendPoint,
} from "@runweave/shared/daily-overview";

function safeExternalUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : "—";
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = new Date(iso);
  if (!Number.isFinite(parsed.valueOf())) return iso;
  return parsed.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function toPercentValue(value: number | null): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return value <= 1 ? value * 100 : value;
}

const formatPercent = (value: number | null): string => {
  const pct = toPercentValue(value);
  return pct == null ? "—" : `${pct.toFixed(1)}%`;
};
const formatMs = (value: number | null): string =>
  value == null || !Number.isFinite(value) ? "—" : `${Math.round(value)} ms`;
const formatMttr = (value: number | null): string =>
  value == null || !Number.isFinite(value)
    ? "—"
    : value < 60
      ? `${Math.round(value)}m`
      : `${(value / 60).toFixed(1)}h`;

const DEPLOY_STATUS_META: Record<string, { label: string; badgeClass: string }> = {
  succeeded: { label: "已上线", badgeClass: "bg-emerald-500/20 text-emerald-200" },
  rolled_back: { label: "已自动回滚", badgeClass: "bg-rose-500/25 text-rose-200" },
  running: { label: "部署中", badgeClass: "bg-sky-500/20 text-sky-200" },
  deferred_busy: { label: "排空顺延", badgeClass: "bg-amber-500/20 text-amber-200" },
  failed: { label: "部署失败", badgeClass: "bg-rose-500/25 text-rose-200" },
};

const PR_STATUS_LABELS: Record<string, string> = {
  merged: "已合并",
  deploying: "部署中",
  deployed_observing: "线上观察",
  verified: "已核销",
  rollback_triggered: "已回滚",
};

interface TrendCardSpec {
  key: string;
  label: string;
  latestText: string;
  secondaryText?: string;
  deltaText: string | null;
  deltaTone: "good" | "bad" | "neutral";
  series: Array<{ date: string; value: number | null; tooltip: string }>;
}

function buildTrendCard(
  key: string,
  label: string,
  points: DailyEvolutionNorthStarTrendPoint[],
  extract: (point: DailyEvolutionNorthStarTrendPoint) => number | null,
  format: (value: number | null) => string,
  higherIsBetter: boolean,
  deltaUnit: "%" | "ms" | "m",
  secondaryText?: string,
): TrendCardSpec {
  const series = points.map((point) => {
    const value = extract(point);
    return { date: point.date, value, tooltip: `${point.date}: ${format(value)}` };
  });
  const defined = series.filter(
    (entry): entry is { date: string; value: number; tooltip: string } =>
      entry.value != null && Number.isFinite(entry.value),
  );
  const latest = defined.at(-1)?.value ?? null;
  const earliest = defined.length >= 2 ? (defined.at(0)?.value ?? null) : null;
  let deltaText: string | null = null;
  let deltaTone: "good" | "bad" | "neutral" = "neutral";

  if (latest != null && earliest != null) {
    const diff = latest - earliest;
    if (Math.abs(diff) < (deltaUnit === "%" ? 0.05 : 0.5)) {
      deltaText = "7日持平";
    } else {
      const sign = diff > 0 ? "+" : "";
      deltaText =
        deltaUnit === "%"
          ? `${sign}${diff.toFixed(1)}pp`
          : deltaUnit === "ms"
            ? `${sign}${Math.round(diff)}ms`
            : `${sign}${Math.round(diff)}m`;
      deltaTone = (higherIsBetter ? diff > 0 : diff < 0) ? "good" : "bad";
    }
  }

  return { key, label, latestText: format(latest), secondaryText, deltaText, deltaTone, series };
}

function MiniSparkBars({ series }: { series: TrendCardSpec["series"] }) {
  if (series.length === 0) {
    return <p className="mt-2 text-[11px] text-slate-500">暂无 7 日样本</p>;
  }
  const values = series
    .map((entry) => entry.value)
    .filter((value): value is number => value != null && Number.isFinite(value));
  const maxValue = values.length > 0 ? Math.max(...values, 1) : 1;

  return (
    <div className="mt-2 flex h-7 items-end gap-1" aria-label="近 7 日趋势条">
      {series.slice(-7).map((entry) => {
        const ratio = entry.value == null ? 0 : Math.max(0.12, entry.value / maxValue);
        return (
          <div key={entry.date} title={entry.tooltip} className="flex h-full flex-1 items-end">
            <div
              className={`w-full rounded-sm ${entry.value == null ? "bg-slate-800/80" : "bg-sky-400/70"}`}
              style={{ height: entry.value == null ? "14%" : `${Math.round(ratio * 100)}%` }}
            />
          </div>
        );
      })}
    </div>
  );
}

export function EvolutionLoopSection({ evolution }: { evolution: DailyEvolutionLoopOverview }) {
  const coveragePct =
    evolution.totalSuites > 0 ? Math.round((evolution.coveredSuites / evolution.totalSuites) * 100) : 0;
  const deployment = evolution.latestDeployment;
  const deployMeta = deployment
    ? (DEPLOY_STATUS_META[deployment.status] ?? {
        label: deployment.status,
        badgeClass: "bg-slate-800 text-slate-200",
      })
    : null;
  const revertUrl = safeExternalUrl(deployment?.revertPrUrl);
  const firstPoint = evolution.northStar7d.at(0);
  const latestPoint = evolution.northStar7d.at(-1);
  const latestCoverageText =
    latestPoint?.livingEvalCoverageRate != null
      ? `覆盖 ${formatPercent(latestPoint.livingEvalCoverageRate)}`
      : `赛道 ${evolution.coveredSuites}/${evolution.totalSuites}`;

  const northStarCards: TrendCardSpec[] = [
    buildTrendCard(
      "crashFailureRate",
      "崩溃 / 故障率",
      evolution.northStar7d,
      (p) => toPercentValue(p.crashFailureRate),
      (v) => (v == null ? "—" : `${v.toFixed(1)}%`),
      false,
      "%",
    ),
    buildTrendCard(
      "firstPassSuccessRate",
      "一次完成率",
      evolution.northStar7d,
      (p) => toPercentValue(p.firstPassSuccessRate),
      (v) => (v == null ? "—" : `${v.toFixed(1)}%`),
      true,
      "%",
    ),
    buildTrendCard(
      "coreInteractionP95Ms",
      "核心交互 P95",
      evolution.northStar7d,
      (p) => p.coreInteractionP95Ms,
      formatMs,
      false,
      "ms",
    ),
    buildTrendCard(
      "livingEval",
      "活体评测通过 / 覆盖",
      evolution.northStar7d,
      (p) => toPercentValue(p.livingEvalPassRate),
      (v) => (v == null ? "—" : `${v.toFixed(1)}%`),
      true,
      "%",
      latestCoverageText,
    ),
    buildTrendCard(
      "mttrMinutes",
      "平均闭环 MTTR",
      evolution.northStar7d,
      (p) => p.mttrMinutes,
      formatMttr,
      false,
      "m",
    ),
  ];

  const hasAlerts = evolution.cooledDownAlerts.length > 0;
  const isFrozen = Boolean(evolution.frozenBadCommit);

  return (
    <section
      data-testid="evolution-loop-section"
      className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/70 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Activity className="h-4 w-4 text-sky-400" />
          <h2 className="text-sm font-semibold text-slate-100">自进化飞轮战报</h2>
          <span
            className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
              isFrozen
                ? "bg-rose-500/25 text-rose-200"
                : hasAlerts
                  ? "bg-amber-500/25 text-amber-200"
                  : "bg-emerald-500/20 text-emerald-200"
            }`}
          >
            {isFrozen ? "部署已冻结" : hasAlerts ? `${evolution.cooledDownAlerts.length} 项熔断冷却` : "全自动运行"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <span>
            当前版本 <code className="font-mono text-slate-200">{shortSha(evolution.currentRevision)}</code>
          </span>
          {evolution.updatedAt ? <span>· 更新于 {formatDateTime(evolution.updatedAt)}</span> : null}
        </div>
      </div>

      {isFrozen ? (
        <div
          data-testid="evolution-frozen-banner"
          role="alert"
          className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-rose-500/45 bg-rose-950/30 px-3.5 py-2.5 text-xs text-rose-100"
        >
          <div className="flex items-start gap-2">
            <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
            <div className="space-y-0.5">
              <p className="font-semibold">
                已冻结坏提交 <code className="font-mono">{shortSha(evolution.frozenBadCommit)}</code> 的自动部署
              </p>
              {evolution.freezeReason ? <p className="text-rose-200/90">{evolution.freezeReason}</p> : null}
            </div>
          </div>
          {revertUrl ? (
            <a
              href={revertUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex shrink-0 items-center gap-1 text-sky-300 underline hover:text-sky-200"
            >
              查看 Revert PR
              <ExternalLink className="h-3 w-3" />
            </a>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <p className="text-[11px] text-slate-400">近 24h 回流活题</p>
          <p className="mt-1 text-lg font-semibold text-slate-50">{evolution.harvestedCases24h}</p>
          <p className="mt-0.5 text-[11px] text-slate-400">活跃题库 {evolution.activeLivingCases} 题</p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <p className="text-[11px] text-slate-400">赛道活体覆盖</p>
          <p className="mt-1 text-lg font-semibold text-slate-50">
            {evolution.coveredSuites} / {evolution.totalSuites}
          </p>
          <p className="mt-0.5 text-[11px] text-slate-400">覆盖率 {coveragePct}%</p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <p className="text-[11px] text-slate-400">已自动合并 PR</p>
          <p className="mt-1 text-lg font-semibold text-slate-50">{evolution.mergedPrs.length}</p>
          <p className="mt-0.5 text-[11px] text-slate-400">全自动经 Git PR 合入 main</p>
        </div>

        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <div className="flex items-center justify-between gap-1">
            <p className="inline-flex items-center gap-1 text-[11px] text-slate-400">
              <Rocket className="h-3 w-3" />
              最近自动部署
            </p>
            {deployMeta ? (
              <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${deployMeta.badgeClass}`}>
                {deployMeta.label}
              </span>
            ) : null}
          </div>
          {deployment ? (
            <>
              <p className="mt-1 font-mono text-sm font-semibold text-slate-100">
                {shortSha(deployment.healthRevision ?? deployment.targetCommitSha)}
                <span className="ml-1.5 font-sans text-[11px] font-normal text-slate-400">
                  {deployment.updateMode}
                </span>
              </p>
              <p className="mt-0.5 truncate text-[11px] text-slate-400">
                {deployment.rollbackReason
                  ? `回滚：${deployment.rollbackReason}`
                  : formatDateTime(deployment.finishedAt ?? deployment.startedAt)}
              </p>
              {revertUrl && !isFrozen ? (
                <a
                  href={revertUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1 inline-flex items-center gap-1 text-[11px] text-sky-300 underline"
                >
                  Revert PR
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : null}
            </>
          ) : (
            <p className="mt-1 text-sm text-slate-400">尚无部署记录</p>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-slate-300">北极星指标（7 日趋势）</h3>
          {firstPoint && latestPoint ? (
            <span className="text-[11px] text-slate-500">
              {firstPoint.date} — {latestPoint.date}
            </span>
          ) : null}
        </div>
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
          {northStarCards.map((card) => (
            <div key={card.key} className="rounded-lg border border-slate-800 bg-slate-950/50 p-2.5">
              <div className="flex items-baseline justify-between gap-1">
                <span className="truncate text-[11px] text-slate-400">{card.label}</span>
                {card.deltaText ? (
                  <span
                    className={`shrink-0 text-[10px] font-medium ${
                      card.deltaTone === "good"
                        ? "text-emerald-300"
                        : card.deltaTone === "bad"
                          ? "text-rose-300"
                          : "text-slate-400"
                    }`}
                  >
                    {card.deltaText}
                  </span>
                ) : null}
              </div>
              <p className="mt-1 text-base font-semibold text-slate-50">{card.latestText}</p>
              {card.secondaryText ? <p className="text-[11px] text-slate-400">{card.secondaryText}</p> : null}
              <MiniSparkBars series={card.series} />
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-300">
          <GitMerge className="h-3.5 w-3.5 text-emerald-400" />
          已自动合并的 PR
        </h3>
        {evolution.mergedPrs.length === 0 ? (
          <p className="rounded-lg border border-slate-800/80 bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
            近期暂无自动合并 PR。
          </p>
        ) : (
          <ul className="divide-y divide-slate-800/80 rounded-lg border border-slate-800 bg-slate-950/50">
            {evolution.mergedPrs.slice(0, 8).map((pr, index) => {
              const href = safeExternalUrl(pr.prUrl);
              const label = `${pr.prNumber != null ? `#${pr.prNumber} ` : ""}${pr.title}`;
              return (
                <li
                  key={`${pr.prNumber ?? "pr"}-${pr.mergeCommitSha ?? index}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                      {pr.suite}
                    </span>
                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-w-0 items-center gap-1 font-medium text-sky-300 hover:underline"
                      >
                        <span className="truncate">{label}</span>
                        <ExternalLink className="h-3 w-3 shrink-0" />
                      </a>
                    ) : (
                      <span className="truncate font-medium text-slate-200">{label}</span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-[11px] text-slate-400">
                    {pr.mergeCommitSha ? (
                      <code className="font-mono text-slate-300">{shortSha(pr.mergeCommitSha)}</code>
                    ) : null}
                    <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-emerald-200">
                      {PR_STATUS_LABELS[pr.status] ?? pr.status}
                    </span>
                    <span>{formatDateTime(pr.updatedAt)}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {hasAlerts ? (
        <div
          data-testid="evolution-cooled-down-alerts"
          className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-950/20 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold text-amber-200">
              <ShieldAlert className="h-3.5 w-3.5" />
              熔断冷却项（需关注）
            </h3>
            <span className="text-[11px] text-amber-200/80">
              展示 {evolution.cooledDownAlerts.length} 项
              {evolution.cooledDownCount > evolution.cooledDownAlerts.length
                ? ` / 共 ${evolution.cooledDownCount} 项冷却中`
                : ""}
            </span>
          </div>
          <ul className="space-y-2">
            {evolution.cooledDownAlerts.map((alert) => {
              const href = safeExternalUrl(alert.prUrl);
              return (
                <li
                  key={alert.fingerprint}
                  className="rounded-md border border-amber-500/30 bg-slate-950/70 px-3 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[11px] text-amber-200">
                        {alert.suite}
                      </span>
                      <span className="font-medium text-slate-100">{alert.title}</span>
                    </div>
                    <span className="text-[11px] text-slate-400">
                      已尝试 {alert.attemptCount} 次
                      {alert.cooldownUntil ? ` · 冷却至 ${formatDateTime(alert.cooldownUntil)}` : ""}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-slate-300">
                    <span>阻断原因：{alert.blockReason ?? "连续失败触发自动熔断冷却"}</span>
                    {href ? (
                      <a
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex shrink-0 items-center gap-1 text-sky-300 underline hover:text-sky-200"
                      >
                        查看关联 PR
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
