import type { TaskWatch } from "@runweave/shared/task-supervision";
import { currentSupervisionDecisions } from "@runweave/shared/task-supervision";
import { LOOP_ACTION_LABEL, VERDICT_STATUS_LABEL } from "./contract-summary";

export function taskSupervisionStatus(watch: TaskWatch) {
  if (!watch.enabled) return "监控已关闭";
  if (watch.status === "watching" && watch.waitingFor)
    return watch.waitingFor === "permission"
      ? "等待你在原终端批准权限"
      : "等待你在原终端回答问题";
  if (watch.pauseReason === "continuation_limit")
    return "已达续接上限 · 任务仍未完成";
  if (watch.pauseReason === "delivery_unknown") return "续接待确认";
  if (watch.status === "error")
    return currentSupervisionDecisions(watch).at(-1)?.deliveryBlock ===
      "draft_unconfirmed"
      ? "任务可以继续 · 自动续接未发送"
      : "监听异常 / 上下文待补充";
  if (watch.status === "paused") return "监控已暂停";
  if (watch.goalState === "needs_review") return "目标待核对 · 暂不自动续接";
  if (watch.goalState === "checking" && !watch.taskStartMessageId.startsWith("pending:"))
    return "正在核对任务目标";
  if (watch.status === "classifying") return "正在判断任务状态";
  if (watch.taskStartMessageId.startsWith("pending:"))
    return "等待新任务 · 终端监听已开启";

  const decision = currentSupervisionDecisions(watch).at(-1);
  const v = decision?.verdict;
  if (v && decision?.goalVersion === watch.goalDefinition?.version) {
    const statusLabel = VERDICT_STATUS_LABEL[v.status];
    const loopLabel = LOOP_ACTION_LABEL[v.loopAction];
    if (v.violationCount > 0) return `${statusLabel} · 触发违规拦截`;
    if (v.status === "succeeded") return `${statusLabel} · 继续监听此终端`;
    return `${statusLabel} · ${loopLabel}`;
  }
  if (watch.verdictStatus && watch.loopAction) {
    const statusLabel = VERDICT_STATUS_LABEL[watch.verdictStatus];
    const loopLabel = LOOP_ACTION_LABEL[watch.loopAction];
    return watch.verdictStatus === "succeeded"
      ? `${statusLabel} · 继续监听此终端`
      : `${statusLabel} · ${loopLabel}`;
  }

  if (decision?.goalVersion === watch.goalDefinition?.version && decision?.assessment?.disposition === "hold")
    return decision.assessment.holdReason === "background_wait"
      ? "等待后台结果 · 继续监听"
      : "判断待核对 · 暂不自动续接";
  if (watch.status === "watching" && watch.outcome === "completed")
    return decision?.assessment
      ? "本轮据报告完成 · 继续监听此终端"
      : "本轮任务已完成 · 继续监听此终端";
  if (watch.status === "watching" && watch.outcome === "blocked")
    return "本轮需要你处理 · 继续监听此终端";
  if (watch.status === "ended")
    return watch.outcome === "completed" ? "目标已达成" : "需要你处理";
  return "正在监听最终回复";
}

export function taskSupervisionNeedsAttention(watch: TaskWatch) {
  const current = currentSupervisionDecisions(watch);
  const latestV2 = current.at(-1)?.verdict;
  const v2NeedsHuman = Boolean(
    latestV2 &&
      current.at(-1)?.goalVersion === watch.goalDefinition?.version &&
      (latestV2.loopAction === "needs_human" ||
        latestV2.status === "needs_clarification" ||
        latestV2.violationCount > 0),
  );
  return (
    v2NeedsHuman ||
    watch.verdictStatus === "needs_clarification" ||
    watch.loopAction === "needs_human" ||
    current.some(
      (d) =>
        !d.verdict &&
        d.goalVersion === watch.goalDefinition?.version &&
        d.assessment?.disposition === "hold" &&
        d.assessment.holdReason !== "background_wait",
    ) ||
    watch.goalState === "needs_review" ||
    watch.waitingFor != null ||
    watch.status === "error" ||
    watch.status === "paused" ||
    watch.pauseReason === "continuation_limit" ||
    watch.pauseReason === "delivery_unknown" ||
    watch.outcome === "blocked"
  );
}
