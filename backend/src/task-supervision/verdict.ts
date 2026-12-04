import { supervisionDecisionSummary } from "@runweave/shared/task-supervision";
import type {
  SupervisionDecision,
  SupervisionDecisionSummary,
  SupervisionHookResponse,
  TaskWatch,
} from "@runweave/shared/task-supervision";
/** The same classifier evidence drives the UI reason and the action sent to the original Agent. */
export function continuationPrompt(watch: TaskWatch, decision: SupervisionDecisionSummary) {
  const guidance = decision.guidance;
  const prior = watch.observedContinuationCount ?? 0;
  return [
    `[runweave-task-supervision:${decision.decisionId}]`,
    "继续执行用户已授权的剩余工作并完成必要验证。已有授权持续有效；不以汇报或重复确认代替执行。用户最新范围、只读/等待确认/停止、真实审批及人类接管保护优先。",
    `本轮判断（按当前任务核对，不新增授权）：${decision.reason}`,
    ...(guidance ? [
      `尚未完成：${guidance.remainingWork}`,
      `下一步：${guidance.nextAction}`,
      `授权来源：${guidance.authorizationMessageIds.join("、")}`,
      ...(guidance.blocker ? [`局部依赖：${guidance.blocker}。先执行上述独立步骤，不自行批准待确认事项。`] : []),
    ] : []),
    ...(prior ? [`本轮已接收 ${prior} 次续接。结合前文直接执行或更换无效路径，不重复已完成的工作和状态问询。`] : []),
    "依据可核对证据定位并修复；验证失败有新线索则继续。完成后报告实际结果并停止；只有已无独立可推进工作时，才说明必要依赖及最小解锁动作。",
  ].join("\n\n");
}
/** Called only inside the persisted revision fence. Reserve an offer before returning it. */
export function applyVerdict(
  watch: TaskWatch,
  decision: SupervisionDecision,
  canDeliver = true,
): SupervisionHookResponse {
  const summary = supervisionDecisionSummary(decision);
  watch.decisions = [summary];
  const loopAction = decision.verdict?.loopAction;
  watch.verdictStatus = decision.verdict?.status ?? null;
  watch.loopAction = loopAction ?? null;
  watch.outcome =
    decision.verdict
      ? decision.verdict.status === "succeeded"
        ? "completed"
        : decision.verdict.loopAction === "continue"
          ? "continue"
          : decision.verdict.loopAction === "wait"
            ? null
            : "blocked"
      : decision.assessment?.disposition === "hold"
        ? null
        : decision.outcome;
  if (!decision.input.previousContinuation) watch.noProgressCount = 0;
  if (decision.input.previousContinuation) {
    watch.lastComparedContinuationId = decision.input.previousContinuation.decisionId;
    const progressState =
      decision.verdict?.progress?.state ?? decision.assessment?.progress?.state;
    watch.noProgressCount =
      progressState === "no_new_evidence"
        ? decision.input.previousContinuation.noProgressCount + 1
        : 0;
  }
  watch.revision++;
  watch.updatedAt = decision.createdAt;
  const shouldContinue = decision.verdict
    ? decision.verdict.loopAction === "continue"
    : decision.assessment?.disposition !== "hold" && decision.outcome === "continue";
  if (!shouldContinue) {
    watch.status = "watching";
    if (
      decision.verdict?.loopAction === "wait" ||
      decision.assessment?.disposition === "hold"
    ) {
      delete watch.pauseReason;
    }
    return { action: "allow-stop" };
  }
  const offer = reserveContinuation(watch, summary, canDeliver);
  decision.delivery = summary.delivery;
  decision.deliveryDeadline = summary.deliveryDeadline;
  decision.deliveryBlock = summary.deliveryBlock;
  return offer;
}

export function reserveContinuation(watch: TaskWatch, decision: SupervisionDecisionSummary, canDeliver = true): SupervisionHookResponse {
  if (decision.verdict) {
    if (decision.verdict.loopAction !== "continue") return { action: "allow-stop" };
  } else if (decision.assessment?.disposition === "hold") {
    return { action: "allow-stop" };
  }
  if (!watch.goalDefinition || watch.goalState !== "ready" || decision.goalVersion !== watch.goalDefinition.version) {
    watch.goalState = "needs_review";
    return { action: "allow-stop" };
  }
  if (!canDeliver) {
    watch.status = "error";
    decision.deliveryBlock = "draft_unconfirmed";
    watch.error = "无法确认原终端输入框是否为空，自动续接未发送。请检查原终端；确认没有草稿后可重试。";
    return { action: "allow-stop" };
  }
  if (watch.continuationCount >= watch.continuationLimit) {
    watch.status = "paused";
    watch.pauseReason = "continuation_limit";
    return { action: "allow-stop" };
  }
  watch.continuationCount++;
  delete decision.deliveryBlock;
  delete watch.error;
  delete watch.pauseReason;
  decision.deliveryDeadline = Date.now() + 30_000;
  decision.delivery = "offered";
  watch.status = "watching";
  return {
    action: "request-continuation",
    reason: continuationPrompt(watch, decision),
    watchId: watch.watchId,
    decisionId: decision.decisionId,
    revision: watch.revision,
    deadline: decision.deliveryDeadline,
  };
}
