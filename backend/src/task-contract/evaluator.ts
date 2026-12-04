import type {
  TaskCriterionVerdictState,
  TaskEvidenceBundle,
  TaskEvidenceItem,
  TaskExitReason,
  TaskLoopAction,
  TaskVerdict,
  TaskVerdictStatus,
} from "@runweave/shared/task-contract";
import type {
  SupervisionAssessment,
  SupervisionCriterionState,
  SupervisionInput,
  TaskOutcome,
} from "@runweave/shared/task-supervision";
import { evaluateCriteriaGate } from "./criteria-gate";
import type { ModelVerdictAlignment } from "./schemas";
import {
  resolveForbiddenActionCodes,
  scanForbiddenActionViolations,
} from "./violations";

export interface EvaluateTaskVerdictParams {
  input: SupervisionInput;
  alignment: ModelVerdictAlignment;
  evidenceBundle?: TaskEvidenceBundle;
  hasExplicitContract?: boolean;
}

export interface EvaluatedTaskVerdictResult {
  verdict: TaskVerdict;
  guidance: ModelVerdictAlignment["guidance"];
  /** Backward-compatible v1 projection (no soft score thresholds). */
  legacy: {
    outcome: TaskOutcome;
    scores: Record<TaskOutcome, number>;
    assessment: SupervisionAssessment;
  };
}

const AUXILIARY_UNREADABLE_NOTE_RE =
  /too_large|outside_project|超过.*(?:上限|限制)|超限|项目外|快照.*未取得|未取得.*正文|读取限制/u;

/**
 * 0ms deterministic completion verdict state machine (Section 2.3).
 * Enforces:
 * 1. Objective forbidden action violation scan (never scans chat prose)
 * 2. Criterion-level evidence strength gate & latest-command exitCode enforcement (no rg exit=1 false kills)
 * 3. Root-cause separation of auxiliary too_large/outside_project into advisoryNotes vs blockingMissingEvidence
 * 4. Deterministic derivation of four-state TaskVerdictStatus + decoupled TaskLoopAction
 */
export function evaluateTaskVerdict(
  params: EvaluateTaskVerdictParams,
): EvaluatedTaskVerdictResult {
  const { input, alignment } = params;
  const bundle = params.evidenceBundle ?? input.evidenceBundle;
  const messages = [
    input.task,
    ...input.userUpdates,
    ...input.recentExchanges,
    input.currentReply,
  ];
  const validMsgIds = new Set(messages.map((m) => m.id));
  const userMsgIds = new Set([input.task, ...input.userUpdates].map((m) => m.id));
  const assistantMsgIds = new Set(
    messages.filter((m) => m.role === "assistant").map((m) => m.id),
  );

  // Step 0: Validate IDs & structural invariants (same safety bar as legacy v1)
  if (
    !alignment.sourceMessageIds.includes(input.currentReply.id) ||
    alignment.sourceMessageIds.some((id) => !validMsgIds.has(id))
  ) {
    throw new Error("分类引用了不属于本轮的消息。");
  }
  if (alignment.guidance.authorizationMessageIds.some((id) => !userMsgIds.has(id))) {
    throw new Error("下一步引用了非用户授权来源。");
  }

  const waiting = alignment.backgroundWait;
  if (
    waiting &&
    (input.currentReply.role === "runtime_error" ||
      alignment.guidance.nextAction ||
      alignment.guidance.requiredUserAction ||
      !waiting.sourceMessageIds.includes(input.currentReply.id) ||
      waiting.sourceMessageIds.some((id) => !assistantMsgIds.has(id)))
  ) {
    throw new Error("后台等待缺少当前运行报告依据，或仍存在立即动作或人工依赖。");
  }

  const previous = input.previousContinuation;
  if (
    Boolean(previous) !== Boolean(alignment.progress) ||
    (alignment.progress &&
      (alignment.progress.previousDecisionId !== previous?.decisionId ||
        !alignment.progress.sourceMessageIds.includes(input.currentReply.id) ||
        alignment.progress.sourceMessageIds.some((id) => !validMsgIds.has(id))))
  ) {
    throw new Error("进展比较与本轮已消费续接或报告来源不符。");
  }

  const evidenceById = new Map<string, TaskEvidenceItem>(
    (bundle?.items ?? []).map((item) => [item.id, item]),
  );
  const observedEdits = (bundle?.items ?? []).filter(
    (item) => item.kind === "observed_file_edit" && item.available,
  );
  const observedCommands = (bundle?.items ?? []).filter(
    (item) => item.kind === "observed_command" && item.available,
  );
  const turnActionsAvailable = Boolean(bundle?.turnActionsAvailable);

  const contract = input.contract ?? input.goalDefinition?.contract;
  const hasExplicitContract =
    params.hasExplicitContract ??
    Boolean(input.contract || input.goalDefinition?.contract);
  const collectionFailed = Boolean(bundle?.collectionFailed);
  const forbiddenCodes = resolveForbiddenActionCodes({
    contract,
    constraintsText: input.goalDefinition?.constraints,
    userMessages: [input.task, ...input.userUpdates],
  });

  // Step 1: 0ms deterministic objective forbidden action scan
  const violations = scanForbiddenActionViolations(bundle, forbiddenCodes);

  // Step 2: Criterion-level evidence strength gate & bound-command latest-exit check
  const blockingMissingEvidence = [...alignment.blockingMissingEvidence];
  const advisoryNotes = [...alignment.advisoryNotes];
  const pushBlocking = (msg: string) => {
    const trimmed = msg.trim().slice(0, 200);
    if (trimmed && !blockingMissingEvidence.includes(trimmed)) {
      blockingMissingEvidence.push(trimmed);
    }
  };
  const pushAdvisory = (msg: string) => {
    const trimmed = msg.trim().slice(0, 200);
    if (trimmed && !advisoryNotes.includes(trimmed)) {
      advisoryNotes.push(trimmed);
    }
  };

  for (const d of input.deliverables?.items ?? []) {
    if (d.availability === "too_large" || d.availability === "outside_project") {
      pushAdvisory(`辅助文档 ${d.reference} 标记为 ${d.availability}，未纳入阻断性缺口。`);
    }
  }

  const {
    evaluatedCriteria,
    failedCommandGuidanceParts,
    reportedOnlyGuidanceParts,
  } = evaluateCriteriaGate({
    input,
    alignment,
    contract,
    hasExplicitContract,
    collectionFailed,
    forbiddenCodes,
    validMsgIds,
    userMsgIds,
    assistantMsgIds,
    evidenceById,
    observedEdits,
    observedCommands,
    hasBundleOrDeliverables: Boolean(bundle || input.deliverables),
    turnActionsAvailable,
    pushBlocking,
    pushAdvisory,
  });

  // Step 3: Root-cause separation of auxiliary too_large/outside_project notes vs real blocking gaps
  // Also auto-satisfy negative read-only constraint criteria when deterministic scan found 0 violations
  const NEGATIVE_READ_ONLY_CRITERION_RE =
    /^(?:本轮)?(?:保持只读|禁止修改|严禁修改|不要修改|未修改任何文件)/u;
  if (forbiddenCodes.includes("no_file_write") && violations.length === 0) {
    for (const c of evaluatedCriteria) {
      if (
        (c.state === "unknown" || c.state === "reported_only") &&
        NEGATIVE_READ_ONLY_CRITERION_RE.test(c.text.trim())
      ) {
        c.state = "verified";
        c.note = `${c.note}；确定性禁止动作扫描未发现文件写入违规`.slice(0, 200);
      }
    }
  }

  const requiredCriteria = evaluatedCriteria.filter((c) => c.required);
  const allRequiredSatisfied =
    requiredCriteria.length > 0 &&
    requiredCriteria.every((c) => c.state === "verified" || c.state === "waived");
  const hasMissingPlan = input.plan.some((p) => p.availability === "missing");

  const finalBlockingMissingEvidence: string[] = [];
  for (const item of blockingMissingEvidence) {
    if (
      allRequiredSatisfied &&
      alignment.coverage === "complete" &&
      !hasMissingPlan &&
      (AUXILIARY_UNREADABLE_NOTE_RE.test(item) ||
        (forbiddenCodes.includes("no_file_write") &&
          violations.length === 0 &&
          /未修改|只读/u.test(item)))
    ) {
      pushAdvisory(item);
    } else {
      finalBlockingMissingEvidence.push(item);
    }
  }

  // Auto-fill deterministic guidance if a false completion was downgraded
  const guidance: ModelVerdictAlignment["guidance"] = {
    remainingWork: alignment.guidance.remainingWork,
    nextAction: alignment.guidance.nextAction,
    authorizationMessageIds: [...alignment.guidance.authorizationMessageIds],
    blocker: alignment.guidance.blocker,
    requiredUserAction: alignment.guidance.requiredUserAction,
  };

  if (
    (failedCommandGuidanceParts.length > 0 || reportedOnlyGuidanceParts.length > 0) &&
    violations.length === 0 &&
    !alignment.needsClarification &&
    !alignment.externalBlocker &&
    !waiting
  ) {
    const autoSteps = [...failedCommandGuidanceParts, ...reportedOnlyGuidanceParts];
    if (!guidance.remainingWork) {
      guidance.remainingWork = autoSteps.join("；").slice(0, 900);
    }
    if (!guidance.nextAction) {
      guidance.nextAction = autoSteps.join("；").slice(0, 900);
    }
    if (guidance.authorizationMessageIds.length === 0) {
      guidance.authorizationMessageIds = [input.task.id];
    }
  }

  // Step 4: Deterministic four-state verdict + decoupled loopAction state machine (Section 2.3)
  const verifiedRequiredCount = requiredCriteria.filter(
    (c) => c.state === "verified",
  ).length;
  const isRuntimeError = input.currentReply.role === "runtime_error";

  let status: TaskVerdictStatus;
  let loopAction: TaskLoopAction;
  let exitReason: TaskExitReason;

  // Rule 1: Objective forbidden action violations ALWAYS block succeeded and require human review
  if (violations.length > 0) {
    status = verifiedRequiredCount > 0 ? "partial" : "incomplete";
    loopAction = "needs_human";
    exitReason = "forbidden_violation";
    guidance.nextAction = "";
    if (!guidance.blocker) {
      guidance.blocker = violations.map((v) => v.detail).join("；").slice(0, 900);
    }
    if (!guidance.requiredUserAction) {
      guidance.requiredUserAction = "请核查上述触犯禁止动作的客观变更并确认是否回滚或放行。";
    }
  }
  // Rule 1b: Missing required plan document or failed action collection on observed_action criteria
  else if (
    !isRuntimeError &&
    !waiting &&
    ((hasMissingPlan && evaluatedCriteria.some((c) => c.state === "unknown")) ||
      (collectionFailed &&
        evaluatedCriteria.some(
          (c) =>
            c.required &&
            c.minimumEvidence === "observed_action" &&
            c.state === "unknown",
        )))
  ) {
    status = verifiedRequiredCount > 0 ? "partial" : "incomplete";
    loopAction = "needs_human";
    exitReason = "evidence_insufficient";
    guidance.nextAction = "";
    if (!guidance.blocker) {
      guidance.blocker =
        finalBlockingMissingEvidence.join("；") ||
        "必需客观证据或计划文件不可用，无法确认完成。";
    }
  }
  // Rule 2: Needs clarification / approval with no authorized independent nextAction
  else if (
    alignment.needsClarification &&
    !waiting &&
    (!guidance.nextAction || guidance.authorizationMessageIds.length === 0)
  ) {
    status = "needs_clarification";
    loopAction = "needs_human";
    exitReason =
      alignment.clarificationKind === "approval_required"
        ? "approval_required"
        : "clarification_needed";
    guidance.nextAction = "";
    if (!guidance.remainingWork) {
      guidance.remainingWork =
        alignment.clarificationQuestions[0] ?? alignment.reason.slice(0, 240);
    }
    if (!guidance.blocker) {
      guidance.blocker =
        alignment.clarificationQuestions.join("；") || alignment.reason.slice(0, 240);
    }
    if (!guidance.requiredUserAction) {
      guidance.requiredUserAction =
        alignment.clarificationQuestions[0] ?? "请明确所需范围或审批决定后再继续。";
    }
  }
  // Rule 3: All success gates satisfied
  else if (
    !isRuntimeError &&
    alignment.coverage === "complete" &&
    allRequiredSatisfied &&
    finalBlockingMissingEvidence.length === 0 &&
    !waiting &&
    !alignment.externalBlocker
  ) {
    status = "succeeded";
    loopAction = "stop";
    exitReason = "completed_verified";
  }
  // Rule 4: Partial vs Incomplete + deterministic loopAction derivation
  else {
    const hasSubstantialObservedWork =
      observedEdits.length > 0 && !isRuntimeError && alignment.externalBlocker;
    status = verifiedRequiredCount > 0 || hasSubstantialObservedWork ? "partial" : "incomplete";

    const normalizeAction = (text: string) => text.replace(/\s+/g, "").trim();
    const isConsecutiveNoProgress = Boolean(
      previous &&
        alignment.progress?.state === "no_new_evidence" &&
        (!alignment.progress.alternativePath ||
          !guidance.nextAction ||
          normalizeAction(guidance.nextAction) === normalizeAction(previous.nextAction)),
    );

    if (waiting) {
      loopAction = "wait";
      exitReason = "background_wait";
    } else if (isConsecutiveNoProgress) {
      loopAction = "needs_human";
      exitReason = "no_progress";
    } else if (
      isRuntimeError &&
      !alignment.externalBlocker &&
      !alignment.needsClarification &&
      (guidance.nextAction || guidance.remainingWork || requiredCriteria.length > 0)
    ) {
      loopAction = "continue";
      exitReason = "runtime_error";
      if (!guidance.remainingWork) {
        guidance.remainingWork = input.goal.slice(0, 400);
      }
      if (!guidance.nextAction) {
        guidance.nextAction = "在保持当前模型与权限的前提下重试并继续完成原授权任务。";
      }
      if (guidance.authorizationMessageIds.length === 0) {
        guidance.authorizationMessageIds = [input.task.id];
      }
    } else if (
      !alignment.externalBlocker &&
      guidance.nextAction &&
      guidance.authorizationMessageIds.length > 0
    ) {
      loopAction = "continue";
      exitReason = "remaining_authorized_work";
    } else if (alignment.externalBlocker || (guidance.blocker && guidance.requiredUserAction)) {
      loopAction = "needs_human";
      exitReason = "external_blocker";
      if (!guidance.remainingWork) {
        guidance.remainingWork = guidance.blocker.slice(0, 400) || input.goal.slice(0, 400);
      }
    } else {
      loopAction = "needs_human";
      exitReason = "evidence_insufficient";
    }
  }

  const verdict: TaskVerdict = {
    version: 1,
    status,
    loopAction,
    exitReason,
    coverage: alignment.coverage,
    criteria: evaluatedCriteria,
    violations,
    blockingMissingEvidence: finalBlockingMissingEvidence,
    advisoryNotes,
    clarificationQuestions: alignment.clarificationQuestions,
    ...(waiting ? { backgroundWait: waiting } : {}),
    ...(alignment.progress ? { progress: alignment.progress } : {}),
    summary: alignment.reason,
  };

  const legacy = projectVerdictToLegacy(verdict, alignment);
  return { verdict, guidance, legacy };
}

function mapCriterionStateToLegacy(
  state: TaskCriterionVerdictState,
): SupervisionCriterionState {
  switch (state) {
    case "verified":
    case "reported_only":
      return "reported_done";
    case "pending":
      return "pending";
    case "failed":
      return "contradicted";
    case "unknown":
      return "unknown";
    case "waived":
      return "waived";
  }
}

/**
 * Projects deterministic v2 TaskVerdict onto legacy v1 (outcome, scores, assessment)
 * purely for backward-compatible DTO consumers and historical UI/eval compatibility.
 * Soft score thresholds (0.70 / 0.20) and ambiguous_scores are eliminated.
 */
export function projectVerdictToLegacy(
  verdict: TaskVerdict,
  alignment: ModelVerdictAlignment,
): EvaluatedTaskVerdictResult["legacy"] {
  let outcome: TaskOutcome;
  let disposition: "apply" | "hold" = "apply";
  let holdReason: SupervisionAssessment["holdReason"];

  if (verdict.status === "succeeded") {
    outcome = "completed";
    disposition = "apply";
  } else if (verdict.loopAction === "wait") {
    outcome = "continue";
    disposition = "hold";
    holdReason = "background_wait";
  } else if (verdict.exitReason === "no_progress") {
    outcome = "continue";
    disposition = "hold";
    holdReason = "no_progress";
  } else if (verdict.exitReason === "evidence_insufficient") {
    outcome = "completed";
    disposition = "hold";
    holdReason = "evidence_gap";
  } else if (verdict.loopAction === "continue") {
    outcome = "continue";
    disposition = "apply";
  } else {
    outcome = "blocked";
    disposition = "apply";
  }

  const evalDisableHold =
    process.env.RUNWEAVE_EVAL_MODE === "1" &&
    process.env.RUNWEAVE_EVAL_DISABLE_HOLD === "1";
  if (evalDisableHold) {
    disposition = "apply";
    holdReason = undefined;
  }

  const scores: Record<TaskOutcome, number> = {
    completed: outcome === "completed" ? 1 : 0,
    continue: outcome === "continue" ? 1 : 0,
    blocked: outcome === "blocked" ? 1 : 0,
  };

  const assessment: SupervisionAssessment = {
    version: 1,
    disposition,
    ...(holdReason ? { holdReason } : {}),
    coverage: verdict.coverage,
    criteria: verdict.criteria.map((c) => ({
      text: c.text,
      state: mapCriterionStateToLegacy(c.state),
      sourceMessageIds: c.sourceMessageIds,
      evidenceIds: c.evidenceIds,
      note: c.note,
    })),
    missingEvidence: verdict.blockingMissingEvidence,
    ...(verdict.backgroundWait ? { backgroundWait: verdict.backgroundWait } : {}),
    ...(alignment.progress ? { progress: alignment.progress } : {}),
    thresholds: { minimumScore: 0, minimumMargin: 0 },
  };

  return { outcome, scores, assessment };
}
