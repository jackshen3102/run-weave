import { ChevronDown, ChevronUp } from "lucide-react";
import type {
  DailyAbnormalTaskItem,
  DailyAiAnalysisSnapshot,
  DailyAiAnomalyItem,
  DailyHarnessAnomalies,
  DailyOpenQualityIssue,
  DailyOverviewResponse,
} from "@runweave/shared/daily-overview";
import { Button } from "../../components/ui/button";
import type { SuijiAnomalyItem } from "./use-suiji-anomalies";

function formatDuration(ms: number | null): string {
  if (ms == null || ms < 0) return "—";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function AiAnomaliesSection({
  aiAnalysis,
  onAction,
}: {
  aiAnalysis: DailyAiAnalysisSnapshot;
  onAction: (item: DailyAiAnomalyItem) => void;
}) {
  const anomalies = aiAnalysis.anomalies;
  const aiDegraded =
    aiAnalysis.status === "failed" || aiAnalysis.status === "unavailable";
  if (anomalies.length === 0 && !aiDegraded) return null;

  return (
    <section
      data-testid="ai-anomalies-section"
      className="space-y-3 rounded-xl border border-violet-500/35 bg-violet-950/10 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-100">
            AI 自动识别的数据异常
          </h2>
          {anomalies.length > 0 ? (
            <span className="rounded-full bg-violet-500/25 px-2 py-0.5 text-xs font-semibold text-violet-200">
              {anomalies.length} 项软异常
            </span>
          ) : null}
        </div>
        <span className="text-xs text-slate-400">正常波动指标已隐藏</span>
      </div>

      {aiDegraded ? (
        <p className="rounded-lg border border-amber-500/30 bg-amber-950/25 px-3 py-2 text-xs text-amber-200">
          {aiAnalysis.errorMessage ??
            (aiAnalysis.status === "unavailable"
              ? "AI 巡检当前不可用，请检查模型或代理配置后重试。"
              : "AI 巡检执行失败，请点击重新 AI 分析重试。")}
        </p>
      ) : null}

      {aiAnalysis.headline ? (
        <div className="rounded-lg border border-violet-500/25 bg-slate-900/80 px-3.5 py-2.5 text-sm text-violet-100">
          {aiAnalysis.headline}
        </div>
      ) : null}

      <div className="space-y-2.5">
        {anomalies.map((item) => (
          <div
            key={item.id}
            data-testid="ai-anomaly-card"
            className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-violet-500/30 bg-slate-900/90 p-3.5"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-violet-500/25 px-2 py-0.5 text-xs font-semibold text-violet-200">
                  AI 数据异常
                </span>
                <span className="text-sm font-medium text-slate-50">
                  {item.title}
                </span>
              </div>
              <p className="text-xs text-slate-300">{item.summary}</p>
              <p className="text-xs text-violet-300">
                基线对比：{item.baselineEvidence}
              </p>
            </div>

            {item.target.kind !== "none" ? (
              <Button
                type="button"
                size="sm"
                onClick={() => onAction(item)}
                className="h-8 shrink-0"
              >
                {item.target.kind === "scheduled-task"
                  ? "查看关联任务"
                  : item.target.kind === "quality-issue"
                    ? "关联交接修复"
                    : "打开随记核对"}
              </Button>
            ) : null}
          </div>
        ))}
      </div>
    </section>
  );
}

export function AbnormalTasksSection({
  tasks,
  succeededTaskCount,
  expandedTaskIds,
  onToggleExpand,
  onOpenTask,
}: {
  tasks: DailyAbnormalTaskItem[];
  succeededTaskCount: number;
  expandedTaskIds: Record<string, boolean>;
  onToggleExpand: (taskId: string) => void;
  onOpenTask: (taskId: string, runId: string) => void;
}) {
  if (tasks.length === 0) return null;

  return (
    <section
      data-testid="abnormal-tasks-section"
      className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-100">
            失败与受阻定时任务
          </h2>
          <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-200">
            {tasks.length} 项异常
          </span>
        </div>
        <span className="text-xs text-slate-400">
          已过滤隐藏 {succeededTaskCount} 项成功任务
        </span>
      </div>

      <div className="space-y-2.5">
        {tasks.map((task) => {
          const expanded = Boolean(expandedTaskIds[task.taskId]);
          const isFailed =
            task.run.status === "failed" && task.run.outcome !== "blocked";
          return (
            <div
              key={task.taskId}
              data-testid="abnormal-task-card"
              className={`rounded-lg border p-3.5 ${
                isFailed
                  ? "border-rose-500/35 bg-rose-950/15"
                  : "border-amber-500/35 bg-amber-950/15"
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                        isFailed
                          ? "bg-rose-500/25 text-rose-200"
                          : "bg-amber-500/25 text-amber-200"
                      }`}
                    >
                      {task.run.outcome === "blocked" ||
                      task.run.status === "waiting"
                        ? "受阻 (blocked)"
                        : task.run.status === "skipped"
                          ? "已跳过 (skipped)"
                          : "失败 (failed)"}
                    </span>
                    <span className="text-sm font-semibold text-slate-50">
                      {task.name}
                    </span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                      {task.provider}
                    </span>
                  </div>
                  <p className="text-xs text-slate-300">
                    {task.run.errorMessage ??
                      task.run.summary ??
                      "运行未成功完成，请打开详情查看完整输出。"}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-slate-400">
                    耗时 {formatDuration(task.run.durationMs)}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    data-testid="open-abnormal-task-btn"
                    onClick={() => onOpenTask(task.taskId, task.run.runId)}
                    className="h-8"
                  >
                    {task.run.recoverable ? "恢复 / 处理任务" : "查看运行详情"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onToggleExpand(task.taskId)}
                    className="h-8 gap-1 border-slate-700 bg-slate-900 text-xs"
                  >
                    {expanded ? (
                      <>
                        收起 <ChevronUp className="h-3.5 w-3.5" />
                      </>
                    ) : (
                      <>
                        详情 <ChevronDown className="h-3.5 w-3.5" />
                      </>
                    )}
                  </Button>
                </div>
              </div>

              {expanded ? (
                <div className="mt-3 border-t border-slate-800/80 pt-2.5 text-xs text-slate-300">
                  计划执行时间：
                  {new Date(task.run.scheduledFor).toLocaleString()}
                  {task.run.latenessMs != null
                    ? ` · 调度延迟 ${Math.round(task.run.latenessMs / 1000)}s`
                    : ""}
                  {task.run.summary ? (
                    <p className="mt-1.5 whitespace-pre-wrap text-slate-400">
                      {task.run.summary}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

export function HarnessAnomaliesSection({ anomalies }: { anomalies: DailyHarnessAnomalies }) {
  const { liveness, evalHealth, items } = anomalies;
  const status = { healthy: "索引已更新", stale: "索引更新超期", unreadable: "索引不可读" }[liveness.status];
  const counts = [
    [evalHealth.failedRunCount, "次评测失败"],
    [evalHealth.abandonedIncompleteCount, "次跑批残缺"],
    [evalHealth.integrityFailedCount, "次完整性失败"],
    [evalHealth.skipJudgeRunCount, "次跳过 Judge"],
    [evalHealth.staleOrFailedCalibrationCount, "份校准需复核"],
  ] as const;
  return (
    <section data-testid="harness-anomalies-section" className="space-y-2 rounded-xl border border-amber-500/35 bg-slate-900/70 p-4">
      <h2 className="text-sm font-semibold text-slate-100">Harness 异常</h2>
      <p className="text-xs text-slate-300">
        {[status, ...counts.filter(([count]) => count > 0).map(([count, label]) => `${count} ${label}`)].join(" · ")}
      </p>
      <ul className="space-y-2">
        {items.slice(0, 2).map(item => (
          <li key={item.id} className="text-sm text-slate-200">
            <strong>{item.title}</strong>{item.suite && <span className="ml-2 text-xs text-slate-400">{item.suite}</span>}
            <p className="text-xs text-slate-300">{item.summary}
              {item.prUrl && <a href={item.prUrl} target="_blank" rel="noopener noreferrer" className="ml-2 text-sky-300 underline">审阅修复</a>}
            </p>
          </li>
        ))}
      </ul>
    </section>
  );
}

type QualityAnomalies = DailyOverviewResponse["qualityAnomalies"];

export function qualityAttentionCount(quality: QualityAnomalies) {
  const observations = quality.observationGroups?.length ?? (quality.overdueObservingCount ? 1 : 0);
  return quality.openIssues.length + observations + Number(quality.storageFull);
}

export function OtherAnomaliesSection({
  quality,
  suijiAnomalies,
  onOpenSuiji,
  onHandoffQualityIssue,
}: {
  quality: QualityAnomalies;
  suijiAnomalies: SuijiAnomalyItem[];
  onOpenSuiji: () => void;
  onHandoffQualityIssue: (issue: DailyOpenQualityIssue) => void;
}) {
  const { storageFull, openIssues: openQualityIssues, observationGroups: groups,
    overdueObservingCount: overdue = 0, overdueObservingClosableCount: closable = 0 } = quality;
  const count = qualityAttentionCount(quality) + suijiAnomalies.length;
  const recurring = groups?.filter(group => group.recurring > 0).length ?? 0;
  if (!count && !overdue) return null;

  return (
    <section
      data-testid="other-anomalies-section"
      className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/70 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-100">
            采集缺报与未闭环质量异常
          </h2>
          <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-xs font-semibold text-amber-200">
            {count} 项待处理
          </span>
        </div>
        <span className="text-xs text-slate-400">
          正常日期与已关闭问题已隐藏
        </span>
      </div>

      <div className="space-y-2.5">
        {overdue > 0 && (
          <details data-testid="overdue-observing" className="text-sm text-slate-300">
            <summary className="cursor-pointer">
              {groups
                ? `近 7 天复发 ${recurring} 组 · 待复核 ${groups.length - recurring} 组 · 可核销 ${closable} 条`
                : `历史观察记录待复核（${overdue} 条，暂无分组）`}
            </summary>
            <p className="my-2 text-xs text-slate-400">
              共 {overdue} 条到期记录。按操作、故障类型和错误码合并，同组有复发证据时只计入复发组。
            </p>
            {groups?.map(group => (
              <div key={group.label} className="flex flex-wrap justify-between gap-2 py-1 text-xs">
                <span className="break-all">{group.label}</span>
                <span>复发 {group.recurring} 条 · 待复核 {group.review} 条</span>
              </div>
            ))}
          </details>
        )}
        {storageFull ? (
          <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-rose-500/35 bg-rose-950/20 p-3.5">
            <div className="space-y-1">
              <span className="rounded-full bg-rose-500/25 px-2 py-0.5 text-xs font-semibold text-rose-200">
                质量存储已满
              </span>
              <p className="text-sm font-medium text-slate-50">
                Quality Workflow 诊断证据存储已达上限（storage_full）
              </p>
            </div>
          </div>
        ) : null}

        {suijiAnomalies.map((item) => (
          <div
            key={item.id}
            data-testid="suiji-anomaly-card"
            className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-950/15 p-3.5"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-amber-500/25 px-2 py-0.5 text-xs font-semibold text-amber-200">
                  {item.badge}
                </span>
                <span className="text-sm font-semibold text-slate-50">
                  {item.title}
                </span>
              </div>
              <p className="text-xs text-slate-300">{item.description}</p>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenSuiji}
              className="h-8 shrink-0 border-slate-700 bg-slate-900"
            >
              打开随记抽屉
            </Button>
          </div>
        ))}

        {openQualityIssues.map((issue) => (
          <div
            key={issue.issueId}
            data-testid="quality-issue-card"
            className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-950/15 p-3.5"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-amber-500/25 px-2 py-0.5 text-xs font-semibold text-amber-200">
                  质量巡检 · {issue.status}
                </span>
                <span className="text-sm font-semibold text-slate-50">
                  {issue.issueId}：{issue.summary}
                </span>
              </div>
              <p className="text-xs text-slate-300">
                影响：{issue.impact} · 建议：{issue.nextAction}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              data-testid="handoff-quality-issue-btn"
              onClick={() => onHandoffQualityIssue(issue)}
              className="h-8 shrink-0"
            >
              交接新终端修复
            </Button>
          </div>
        ))}
      </div>
    </section>
  );
}
