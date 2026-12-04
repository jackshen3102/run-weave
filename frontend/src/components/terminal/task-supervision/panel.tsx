import { SupervisionGoalHistory } from "./goal-history";
import { SupervisionGoalCard, SupervisionGoalPanel, type GoalView } from "./goal-panel";
import { SupervisionHistory } from "./history";
import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useQueryClient } from "@tanstack/react-query";
import type {
  ChangeSupervisionResponse,
  StartSupervisionRequest,
  SupervisionDiscovery,
  TaskOutcome,
} from "@runweave/shared/task-supervision";
import {
  currentSupervisionDecisions,
  supervisionDecisionLabel,
} from "@runweave/shared/task-supervision";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import {
  startTaskSupervision,
  changeTaskSupervision,
  getTaskWatch,
} from "../../../services/task-supervision";
import { HttpError } from "../../../services/http";
import { Button } from "../../ui/button";
import { SupervisionDecisionDetails } from "./decision-details";
import {
  LOOP_ACTION_LABEL,
  VERDICT_STATUS_LABEL,
  verdictBadgeTone,
} from "./contract-summary";
import { useTaskSupervisionQuery } from "../../../features/terminal/queries/task-supervision";
import { taskSupervisionStatus } from "./status";
const labels: Record<TaskOutcome, string> = {
  completed: "任务已完成",
  blocked: "需要你处理",
  continue: "任务可以继续",
};
export function TerminalTaskSupervisionPanel({
  sessionId,
}: {
  sessionId: string | null;
}) {
  const { scope, token } = useTerminalRuntime();
  if (!sessionId)
    return (
      <p className="p-4 text-xs text-slate-400">
        选择一个终端以开启长任务监控。
      </p>
    );
  return (
    <SupervisionContent
      key={`${scope}:${token}:${sessionId}`}
      sessionId={sessionId}
    />
  );
}
function SupervisionContent({ sessionId }: { sessionId: string }) {
  const { apiBase, token, scope, onAuthExpired } = useTerminalRuntime();
  const queryClient = useQueryClient();
  const [goalView, setGoalView] = useState<GoalView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  const submitting = useRef(false);
  const query = useTaskSupervisionQuery(sessionId);
  const discovery = query.data;
  const watch = discovery?.watch;
  const decisions = watch ? currentSupervisionDecisions(watch) : [];
  const decision = decisions.at(-1) ?? watch?.decisions.at(-1);
  const previousDecision = !!decision && (decision.contextRevision !== watch?.contextRevision || decision.goalVersion !== watch?.goalDefinition?.version);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setNotice(null);
    setGoalView(null);
  }, [watch?.watchId, discovery?.target?.threadId, discovery?.target?.panelId, discovery?.target?.executorGeneration]);
  const applyWatch = useMemoizedFn(async (updated: ChangeSupervisionResponse) => {
    const queryKey = ["task-supervision", scope, sessionId];
    await queryClient.cancelQueries({ queryKey, exact: true });
    if (!mounted.current) return;
    queryClient.setQueryData<SupervisionDiscovery>(queryKey, (current) => current
      ? { ...current, watch: updated, threadTitle: updated ? current.threadTitle : null }
      : current);
  });
  const fail = useMemoizedFn((error: unknown) => {
    if (!mounted.current) return;
    if (error instanceof HttpError && error.status === 401) onAuthExpired?.();
    setNotice(error instanceof Error ? error.message : "操作失败。");
  });
  const start = useMemoizedFn(async (request: StartSupervisionRequest) => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const updated = await startTaskSupervision(apiBase, token, request);
      await applyWatch(updated);
      if (mounted.current) {
        await query.refetch();
      }
    } catch (error) {
      fail(error);
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  });
  const change = useMemoizedFn(async (action: "pause" | "resume" | "reset") => {
    if (!watch || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setNotice(null);
    try {
      let updated: ChangeSupervisionResponse;
      try {
        updated = await changeTaskSupervision(apiBase, token, watch.watchId, {
          action,
          expectedRevision: watch.revision,
        });
      } catch (error) {
        if (
          action !== "pause" ||
          !(error instanceof HttpError) ||
          error.status !== 409
        )
          throw error;
        const latest = await getTaskWatch(apiBase, token, watch.watchId);
        updated = await changeTaskSupervision(apiBase, token, watch.watchId, {
          action,
          expectedRevision: latest.revision,
        });
      }
      await applyWatch(updated);
      if (mounted.current) await query.refetch();
    } catch (error) {
      fail(error);
      if (mounted.current) void query.refetch();
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  });
  const retry = useMemoizedFn(async () => {
    if (submitting.current || !watch || !decision || !discovery?.inputVersion) return;
    submitting.current = true;
    setBusy(true);
    setNotice(null);
    try {
      await changeTaskSupervision(apiBase, token, watch.watchId, {
        action: "retry-continuation", expectedRevision: watch.revision,
        decisionId: decision.decisionId, expectedInputVersion: discovery.inputVersion,
      });
    } catch (error) { fail(error); }
    finally {
      if (mounted.current) { await query.refetch(); setBusy(false); }
      submitting.current = false;
    }
  });
  if (watch && goalView) return <SupervisionGoalPanel key={`${watch.watchId}:${goalView}`} watch={watch} initialView={goalView} offline={query.isError} close={() => setGoalView(null)} refresh={() => query.refetch()} applied={() => { setGoalView(null); setNotice("目标已采用。监控开启且存在有效最终回复时会重新判断。"); }} />;
  return (
    <section
      aria-label="长任务监控"
      data-testid="terminal-task-supervision"
      className="flex h-full min-h-0 flex-col text-slate-200"
    >
      <header className="border-b border-slate-800 p-4">
        <h2 className="text-sm font-semibold">长任务监控</h2>
        <p className="mt-1 text-[11px] text-slate-400">
          监听此终端的 Agent 事件 · 处理最终回复
        </p>
        <p className="mt-1 text-[11px] text-slate-400">
          关闭将清空此终端的监控数据，再次开启重新开始。
        </p>
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
        {(notice || query.error || watch?.error) && (
          <p role="status" className="break-words text-xs text-amber-300">
            {notice ?? query.error?.message ?? watch?.error}
          </p>
        )}
        {!watch && (
          <p className="text-xs leading-6 text-slate-400">
            {query.isPending
              ? "正在读取当前任务…"
              : "开启后持续监听此终端的 Agent 最终回复，切换会话无需重新开启。"}
          </p>
        )}
        {!discovery?.capability.supported && (
          <p className="text-xs leading-6 text-amber-300">
            {discovery?.capability.reason}
          </p>
        )}
        {watch && (
          <>
            <p
              className={`text-sm font-medium ${watch.pauseReason === "continuation_limit" || watch.status === "error" ? "text-amber-300" : "text-sky-300"}`}
            >
              {taskSupervisionStatus(watch)}
            </p>
            <SupervisionGoalCard watch={watch} disabled={busy || query.isError || watch.taskStartMessageId.startsWith("pending:")} open={setGoalView} />
            <div className="space-y-2">
              <Button size="sm" variant="outline" disabled={busy || query.isError || !discovery?.capability.supported} onClick={() => void change("reset")}>
                从最新请求重置
              </Button>
              <p className="text-[11px] leading-5 text-slate-400">
                清空此终端的监控历史、目标与续接状态，从最近一条用户请求开始判断。Agent 对话保留。
              </p>
            </div>
            <div className="rounded border border-slate-800 bg-slate-900 p-3">
              <p className="text-xs">
                已使用续接额度 <strong>{watch.continuationCount}/3</strong>
              </p>
              <div className="mt-3 flex gap-2">
                {[1, 2, 3].map((n) => (
                  <span
                    key={n}
                    className={`h-1.5 flex-1 rounded ${n <= watch.continuationCount ? "bg-sky-500" : "bg-slate-700"}`}
                  />
                ))}
              </div>
              <p className="mt-2 text-[11px] text-slate-500">
                新会话重置任务；同会话的新用户输入更新要求并重置本轮额度。
              </p>
              {decisions.some((d) =>
                ["offered", "unknown"].includes(d.delivery),
              ) && (
                <p className="mt-2 text-[11px] text-amber-300">
                  有一条续接尚未确认接收，已保留额度，不会重复发送。
                </p>
              )}
            </div>
            {decision && (
              <div className="space-y-3">
                <h3 className="text-[11px] text-slate-400">
                  {previousDecision || watch.status === "classifying"
                    ? `上次判断${decision.goalVersion ? ` · 目标 v${decision.goalVersion}` : " · 旧版目标"}`
                    : "最新判断"}
                </h3>
                <p className="text-sm">{supervisionDecisionLabel(decision)}</p>
                {decision.verdict && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span
                      className={`rounded border px-2 py-0.5 font-medium ${verdictBadgeTone(decision.verdict.status)}`}
                    >
                      {VERDICT_STATUS_LABEL[decision.verdict.status]}
                    </span>
                    <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300">
                      {LOOP_ACTION_LABEL[decision.verdict.loopAction]}
                    </span>
                    {decision.verdict.violationCount > 0 && (
                      <span className="rounded border border-rose-800/70 bg-rose-950/40 px-2 py-0.5 text-rose-300">
                        违规 {decision.verdict.violationCount}
                      </span>
                    )}
                    {decision.verdict.blockingMissingEvidence.length > 0 && (
                      <span className="rounded border border-amber-800/60 bg-amber-950/30 px-2 py-0.5 text-amber-300">
                        缺口 {decision.verdict.blockingMissingEvidence.length}
                      </span>
                    )}
                    {decision.verdict.advisoryNotes.length > 0 && (
                      <span className="rounded border border-slate-700 px-2 py-0.5 text-slate-400">
                        备注 {decision.verdict.advisoryNotes.length}
                      </span>
                    )}
                  </div>
                )}
                {(decision.verdict
                  ? decision.verdict.loopAction === "continue"
                  : decision.outcome === "continue" && decision.assessment?.disposition !== "hold") && (
                  <div className="space-y-2 text-xs text-amber-300">
                    <p>{decision.delivery === "not_requested" ? "自动续接未发送" : decision.delivery === "observed" ? "原会话已接收续接" : "续接已尝试发送，等待原会话确认"}</p>
                    {!previousDecision && watch.enabled && watch.status === "error" && decision.deliveryBlock === "draft_unconfirmed" && decision.delivery === "not_requested" && (
                      <Button size="sm" variant="outline" disabled={busy || !discovery?.inputVersion} onClick={() => void retry()}>
                        确认输入框为空并重试
                      </Button>
                    )}
                  </div>
                )}
                <p className="text-xs leading-6 text-slate-400">
                  {!decision.verdict && decision.assessment?.disposition === "hold"
                    ? `${decision.assessment.note} · 候选结果未采用，不会自动续接。`
                    : decision.reason}
                </p>
                {!decision.verdict && (
                  <>
                    <p className="text-[11px] text-slate-500">
                      {decision.legacyArchive ? "旧版三分类相对评分（只读归档）" : "选项评分 · Codex 相对评分"}
                    </p>
                    {(["completed", "blocked", "continue"] as const).map(
                      (option) => (
                        <div
                          key={option}
                          className={`flex justify-between rounded p-2 text-xs ${option === decision.outcome ? "bg-sky-950 text-sky-300" : "text-slate-500"}`}
                        >
                          <span>{labels[option]}</span>
                          <span>{(decision.scores[option] * 100).toFixed(1)}</span>
                        </div>
                      ),
                    )}
                  </>
                )}
                <SupervisionDecisionDetails key={decision.decisionId} watchId={watch.watchId} decision={decision} />
              </div>
            )}
            <details className="text-[11px] leading-6 text-slate-500">
              <summary>监听身份与活动</summary>
              <p className="break-all">
                watch {watch.watchId}
                <br />
                thread {watch.target.threadId}
                <br />
                更新于 {new Date(watch.updatedAt).toLocaleString()}
              </p>
            </details>
            <SupervisionGoalHistory key={`goals:${watch.watchId}:${watch.goalDefinition?.revisionId ?? "empty"}`} watchId={watch.watchId} />
            <SupervisionHistory key={`decisions:${watch.watchId}:${watch.decisions.at(-1)?.decisionId ?? "empty"}`} watchId={watch.watchId} />
          </>
        )}
      </div>
      <footer className="flex items-center justify-between gap-3 border-t border-slate-800 p-4">
        <span className="text-xs text-slate-400">
          终端监控 · 切换会话后保持开启
        </span>
        <Button
          size="sm"
          role="switch"
          aria-label="终端任务监控"
          aria-checked={watch?.enabled ?? false}
          disabled={
            busy || (!watch?.enabled && !discovery?.capability.supported)
          }
          onClick={() => {
            if (watch) void change(watch.enabled ? "pause" : "resume");
            else if (discovery?.target)
              void start({
                target: discovery.target,
                taskStartMessageId: "",
                goal: "",
                planPaths: [],
                requestId: crypto.randomUUID(),
              });
          }}
        >
          {busy ? "处理中…" : watch?.enabled ? "已开启" : "开启监控"}
        </Button>
      </footer>
    </section>
  );
}
