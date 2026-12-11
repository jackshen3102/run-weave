import type { ActivityFactDto } from "@runweave/shared/activity";
import type { TaskWatch } from "@runweave/shared/task-supervision";
import type { CodeReviewRun } from "@runweave/shared/terminal/code-review";
import type { TerminalTask } from "@runweave/shared/terminal/task";
import {
  TRAJECTORY_SPAN_ID_PREFIX,
  type TrajectoryId,
  type TrajectorySpan,
  type TrajectorySpanStatus,
} from "@runweave/shared/trajectory";
import type { TerminalSessionRecord } from "../terminal/manager/manager";
import { redactTrajectoryText } from "./redaction";

export interface TrajectoryReviewSnapshotItem {
  sourceTerminalId: string;
  trajectoryId?: string;
  parentSpanId?: string;
  run: CodeReviewRun;
}

export function terminalSpanId(terminalSessionId: string): string {
  return `${TRAJECTORY_SPAN_ID_PREFIX}term_${terminalSessionId}`;
}

function mapResultStatus(status: string | undefined): TrajectorySpanStatus {
  if (status === "succeeded") return "succeeded";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  return "unknown";
}

function mapTaskStatus(task: TerminalTask): TrajectorySpanStatus {
  const latestDispatch = task.dispatches.at(-1);
  const receipt = latestDispatch?.sourceDelivery?.receipt;
  if (receipt) {
    if (receipt.outcome === "completed") return "succeeded";
    if (
      receipt.outcome === "turn_failed" ||
      receipt.outcome === "startup_failed" ||
      receipt.outcome === "dispatch_failed" ||
      receipt.outcome === "execution_failed"
    ) {
      return "failed";
    }
  }
  if (task.phase === "unavailable") return "failed";
  if (latestDispatch?.turnStatus === "failed") return "failed";
  if (latestDispatch?.turnStatus === "interrupted") return "cancelled";
  if (latestDispatch?.turnStatus === "completed") return "succeeded";
  if (
    task.phase === "creating" ||
    task.phase === "created" ||
    task.phase === "starting" ||
    task.phase === "ready"
  ) {
    return "running";
  }
  return "unknown";
}

function mapReviewStatus(run: CodeReviewRun): TrajectorySpanStatus {
  if (run.phase === "preparing" || run.phase === "starting" || run.phase === "reviewing") {
    return "running";
  }
  if (run.phase === "blocked") return "blocked";
  if (run.phase === "failed") return "failed";
  if (run.phase === "cancelled") return "cancelled";
  if (run.phase === "completed") {
    return run.caseStatus === "passed" || run.findingCount === 0 ? "succeeded" : "blocked";
  }
  return "unknown";
}

function mapSupervisionStatus(watch: TaskWatch): TrajectorySpanStatus {
  if (watch.status === "watching" || watch.status === "classifying") return "running";
  if (watch.status === "error") return "failed";
  if (watch.status === "paused") return "blocked";
  if (watch.verdictStatus === "succeeded") return "succeeded";
  if (watch.loopAction === "needs_human" || watch.verdictStatus === "needs_clarification") {
    return "blocked";
  }
  if (watch.status === "ended") return "succeeded";
  return "unknown";
}

function parseExitCodeFromCode(code: string | undefined): number | null {
  if (!code) return null;
  const match = /^exit_code:(-?\d+)$/.exec(code.trim());
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function readStringPayload(
  payload: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function readNumberPayload(
  payload: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  }
  return undefined;
}

export function buildTerminalAndHandoffSpans(params: {
  trajectoryId: TrajectoryId;
  rootTerminalSessionId: string;
  rootStartedAt: string;
  terminalIds: ReadonlySet<string>;
  sessionsById: ReadonlyMap<string, TerminalSessionRecord>;
  terminalParentSpanMap: Map<string, string>;
}): TrajectorySpan[] {
  const { trajectoryId, rootTerminalSessionId, rootStartedAt, terminalIds, sessionsById, terminalParentSpanMap } = params;
  const spans: TrajectorySpan[] = [];
  const rootSession = sessionsById.get(rootTerminalSessionId);
  const rootThreadId = !rootSession?.trajectoryId || rootSession.trajectoryId === trajectoryId
    ? (rootSession?.trajectoryThreadId ?? rootSession?.threadId)
    : undefined;
  spans.push({
    spanId: terminalSpanId(rootTerminalSessionId),
    trajectoryId,
    kind: "root_terminal",
    label: redactTrajectoryText(rootSession?.alias?.trim() || rootSession?.command || rootTerminalSessionId, 120),
    ...(rootSession?.threadProvider ? { agent: rootSession.threadProvider } : {}),
    terminalSessionId: rootTerminalSessionId,
    ...(rootThreadId ? { threadId: rootThreadId } : {}),
    startedAt: rootStartedAt,
    ...(rootSession?.status === "exited" ? { endedAt: rootSession.lastActivityAt.toISOString() } : {}),
    status:
      rootSession?.status === "exited"
        ? rootSession.exitCode && rootSession.exitCode !== 0
          ? "failed"
          : "succeeded"
        : rootSession
          ? "running"
          : "unknown",
    pointer: { authority: "activity", locator: `terminal://${rootTerminalSessionId}` },
  });
  terminalParentSpanMap.set(rootTerminalSessionId, terminalSpanId(rootTerminalSessionId));

  for (const tid of terminalIds) {
    if (tid === rootTerminalSessionId) continue;
    const session = sessionsById.get(tid);
    if (
      session?.source?.type === "terminal" &&
      (session.source.relation === "context-handoff" || session.source.relation === "agent-fork")
    ) {
      const spanId = session.parentTrajectorySpanId || terminalSpanId(tid);
      terminalParentSpanMap.set(tid, spanId);
      spans.push({
        spanId,
        parentSpanId: terminalSpanId(session.source.terminalSessionId),
        trajectoryId,
        kind: "handoff",
        label: redactTrajectoryText(
          `${session.source.relation === "agent-fork" ? "Fork" : "Handoff"} -> ${session.alias?.trim() || session.threadProvider || tid}`,
          120,
        ),
        ...(session.threadProvider ? { agent: session.threadProvider } : {}),
        terminalSessionId: tid,
        ...(session.threadId ? { threadId: session.threadId } : {}),
        startedAt: session.createdAt.toISOString(),
        ...(session.status === "exited"
          ? { endedAt: session.lastActivityAt.toISOString() }
          : {}),
        status:
          session.status === "exited"
            ? session.exitCode && session.exitCode !== 0
              ? "failed"
              : "succeeded"
            : "running",
        pointer: { authority: "activity", locator: `terminal://${tid}` },
      });
    }
  }
  return spans;
}

export function buildSubtaskSpans(params: {
  trajectoryId: TrajectoryId;
  rootTerminalSessionId: string;
  tasks: readonly TerminalTask[];
  reviews: readonly TrajectoryReviewSnapshotItem[];
  terminalParentSpanMap: Map<string, string>;
}): TrajectorySpan[] {
  const { trajectoryId, rootTerminalSessionId, tasks, reviews, terminalParentSpanMap } = params;
  const spans: TrajectorySpan[] = [];
  const reviewTaskIds = new Set(reviews.map((item) => `code-review:${item.run.reviewId}`));
  for (const task of tasks) {
    if (reviewTaskIds.has(task.taskId)) continue;
    const spanId = task.parentSpanId || `${TRAJECTORY_SPAN_ID_PREFIX}task_${task.taskId}`;
    const parentTermId = task.sourceTerminalSessionId ?? rootTerminalSessionId;
    if (task.terminalSessionId) {
      terminalParentSpanMap.set(task.terminalSessionId, spanId);
    }
    const receipt = task.dispatches.at(-1)?.sourceDelivery?.receipt;
    const editedFiles = receipt?.actions?.editedFiles?.slice(0, 20);
    const summary = receipt?.finalSummary || receipt?.error?.message || task.error || undefined;
    const status = mapTaskStatus(task);
    const endedAt = receipt?.completedAt ?? (status !== "running" ? task.updatedAt : undefined);
    const durationMs =
      endedAt && Number.isFinite(Date.parse(endedAt)) && Number.isFinite(Date.parse(task.createdAt))
        ? Math.max(0, Date.parse(endedAt) - Date.parse(task.createdAt))
        : undefined;
    spans.push({
      spanId,
      parentSpanId: terminalParentSpanMap.get(parentTermId) ?? terminalSpanId(parentTermId),
      trajectoryId,
      kind: "subtask",
      label: redactTrajectoryText(task.goal, 140),
      agent: task.provider,
      ...(task.terminalSessionId ? { terminalSessionId: task.terminalSessionId } : {}),
      ...(task.threadId ? { threadId: task.threadId } : {}),
      startedAt: task.createdAt,
      ...(endedAt ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      status,
      ...(receipt?.error?.code ? { code: receipt.error.code } : {}),
      details: {
        taskId: task.taskId,
        ...(summary ? { summary: redactTrajectoryText(summary, 200) } : {}),
        ...(editedFiles?.length ? { editedFiles } : {}),
      },
      pointer: { authority: "terminal_task", locator: `task://${task.taskId}` },
    });

    if (receipt?.actions?.commands?.length) {
      for (let idx = 0; idx < receipt.actions.commands.length; idx += 1) {
        const cmd = receipt.actions.commands[idx]!;
        const exitCode = cmd.exitCode ?? null;
        spans.push({
          spanId: `${spanId}_cmd_${idx}`,
          parentSpanId: spanId,
          trajectoryId,
          kind: "tool_exec",
          label: redactTrajectoryText(cmd.command, 120),
          agent: task.provider,
          ...(task.terminalSessionId ? { terminalSessionId: task.terminalSessionId } : {}),
          startedAt: receipt.completedAt,
          endedAt: receipt.completedAt,
          status: exitCode === null ? "unknown" : exitCode === 0 ? "succeeded" : "failed",
          ...(exitCode !== null ? { code: `exit_code:${exitCode}` } : {}),
          details: { command: redactTrajectoryText(cmd.command, 140), exitCode },
          pointer: { authority: "terminal_task", locator: `task://${task.taskId}#cmd-${idx}` },
        });
      }
    }
  }
  return spans;
}

export function buildReviewAndSupervisionSpans(params: {
  trajectoryId: TrajectoryId;
  reviews: readonly TrajectoryReviewSnapshotItem[];
  watches: readonly TaskWatch[];
  terminalParentSpanMap: Map<string, string>;
}): TrajectorySpan[] {
  const { trajectoryId, reviews, watches, terminalParentSpanMap } = params;
  const spans: TrajectorySpan[] = [];

  for (const entry of reviews) {
    const { run } = entry;
    const spanId = entry.parentSpanId || `${TRAJECTORY_SPAN_ID_PREFIX}review_${run.reviewId}`;
    if (run.reviewerTerminalId) {
      terminalParentSpanMap.set(run.reviewerTerminalId, spanId);
    }
    const status = mapReviewStatus(run);
    const endedAt = status !== "running" ? run.updatedAt : undefined;
    const durationMs =
      endedAt && Number.isFinite(Date.parse(endedAt)) && Number.isFinite(Date.parse(run.createdAt))
        ? Math.max(0, Date.parse(endedAt) - Date.parse(run.createdAt))
        : undefined;
    spans.push({
      spanId,
      parentSpanId:
        terminalParentSpanMap.get(entry.sourceTerminalId) ?? terminalSpanId(entry.sourceTerminalId),
      trajectoryId,
      kind: "code_review",
      label: redactTrajectoryText(`${run.kind === "plan" ? "Plan" : "Code"} Review round ${run.round}`, 120),
      ...(run.reviewerProvider ? { agent: run.reviewerProvider } : {}),
      ...(run.reviewerTerminalId ? { terminalSessionId: run.reviewerTerminalId } : {}),
      startedAt: run.createdAt,
      ...(endedAt ? { endedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      status,
      ...(run.error?.code ? { code: run.error.code } : {}),
      metrics: { round: run.round },
      details: {
        reviewId: run.reviewId,
        reviewKind: run.kind ?? "code",
        findingCount: run.findingCount,
        ...(run.summary ? { summary: redactTrajectoryText(run.summary, 200) } : {}),
        ...(run.error?.message ? { blocker: redactTrajectoryText(run.error.message, 180) } : {}),
      },
      pointer: { authority: "code_review", locator: `review://${run.reviewId}` },
    });
  }

  for (const watch of watches) {
    const ownerTerm = watch.target.terminalSessionId;
    const summaryParts = [
      `status=${watch.status}`,
      watch.verdictStatus ? `verdict=${watch.verdictStatus}` : null,
      watch.loopAction ? `action=${watch.loopAction}` : null,
      watch.continuationCount ? `continuations=${watch.continuationCount}` : null,
      watch.goal ? `goal=${redactTrajectoryText(watch.goal, 90)}` : null,
    ].filter(Boolean);
    spans.push({
      spanId: `${TRAJECTORY_SPAN_ID_PREFIX}sup_${watch.watchId}`,
      parentSpanId: terminalParentSpanMap.get(ownerTerm) ?? terminalSpanId(ownerTerm),
      trajectoryId,
      kind: "supervision",
      label: `Supervision (${watch.status})`,
      terminalSessionId: ownerTerm,
      threadId: watch.target.threadId,
      startedAt: watch.createdAt,
      endedAt: watch.updatedAt,
      status: mapSupervisionStatus(watch),
      details: { summary: summaryParts.join(", ") },
      pointer: { authority: "supervision", locator: `supervision://${watch.watchId}` },
    });
  }
  return spans;
}

const TURN_FACT_DEDUP_WINDOW_MS = 2_000;

export type ActivitySpanFact = Pick<ActivityFactDto,
  "activityOffset" | "scope" | "occurredAt" | "actor" | "eventId" | "eventName" |
  "correlationId" | "parentEventId" | "payload" | "result" | "contentDescriptors">;

function scoreToolCompletedFact(fact: ActivitySpanFact): number {
  let score = 0;
  const resolved = mapResultStatus(fact.result?.status);
  // Authoritative non-unknown completion status always outranks an earlier unknown/NULL row.
  if (resolved !== "unknown") score += 100;
  if (fact.result?.code) score += 20;
  if (readNumberPayload(fact.payload, ["exitCode", "exit_code"]) !== undefined) score += 10;
  if (readStringPayload(fact.payload, ["command"])) score += 2;
  if (readStringPayload(fact.payload, ["filePath", "file_path", "path"])) score += 2;
  if (fact.contentDescriptors.length > 0) score += 1;
  return score;
}

export function buildActivityFactSpans(params: {
  trajectoryId: TrajectoryId;
  rootTerminalSessionId: string;
  facts: readonly ActivitySpanFact[];
  terminalParentSpanMap: ReadonlyMap<string, string>;
  terminalIdByBrowserGroup?: ReadonlyMap<string, string>;
}): TrajectorySpan[] {
  const {
    trajectoryId,
    rootTerminalSessionId,
    facts,
    terminalParentSpanMap,
    terminalIdByBrowserGroup,
  } = params;
  const sorted = [...facts].sort(
    (a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.activityOffset - b.activityOffset,
  );
  const resolveFactTermId = (fact: ActivitySpanFact): string =>
    fact.scope.terminalSessionId ??
    (fact.scope.browserGroupId
      ? terminalIdByBrowserGroup?.get(fact.scope.browserGroupId)
      : undefined) ??
    rootTerminalSessionId;

  const requestedMetaByToolUseId = new Map<
    string,
    { startedAt: string; command?: string; filePath?: string }
  >();
  const bestCompletedFactByKey = new Map<string, ActivitySpanFact>();
  const completedToolKeys = new Set<string>();
  const seenRequestedToolKeys = new Set<string>();

  for (const fact of sorted) {
    const factTermId = resolveFactTermId(fact);
    const toolUseId = fact.scope.operationId ?? readStringPayload(fact.payload, ["toolUseId"]);
    if (!toolUseId) continue;
    const toolKey = `${factTermId}|${toolUseId}`;
    if (fact.eventName === "agent.tool.requested") {
      const existing = requestedMetaByToolUseId.get(toolKey);
      const command = readStringPayload(fact.payload, ["command"]) ?? existing?.command;
      const filePath =
        readStringPayload(fact.payload, ["filePath", "file_path", "path"]) ??
        existing?.filePath;
      requestedMetaByToolUseId.set(toolKey, {
        startedAt: existing?.startedAt ?? fact.occurredAt,
        ...(command ? { command } : {}),
        ...(filePath ? { filePath } : {}),
      });
    } else if (fact.eventName === "agent.tool.completed") {
      completedToolKeys.add(toolKey);
      const existingReq = requestedMetaByToolUseId.get(toolKey);
      const completedCmd = readStringPayload(fact.payload, ["command"]) ?? existingReq?.command;
      const completedFile =
        readStringPayload(fact.payload, ["filePath", "file_path", "path"]) ??
        existingReq?.filePath;
      if (completedCmd || completedFile) {
        requestedMetaByToolUseId.set(toolKey, {
          startedAt: existingReq?.startedAt ?? fact.occurredAt,
          ...(completedCmd ? { command: completedCmd } : {}),
          ...(completedFile ? { filePath: completedFile } : {}),
        });
      }
      const prev = bestCompletedFactByKey.get(toolKey);
      if (!prev || scoreToolCompletedFact(fact) > scoreToolCompletedFact(prev)) {
        bestCompletedFactByKey.set(toolKey, fact);
      }
    }
  }

  const emittedCompletedToolKeys = new Set<string>();
  const lastTurnMsByKey = new Map<string, number>();

  const spans: TrajectorySpan[] = [];
  for (const fact of sorted) {
    const factTermId = resolveFactTermId(fact);
    const parentSpanId =
      fact.parentEventId ?? terminalParentSpanMap.get(factTermId) ?? terminalSpanId(factTermId);

    if (fact.eventName === "agent.tool.completed") {
      const toolUseId = fact.scope.operationId ?? readStringPayload(fact.payload, ["toolUseId"]);
      const toolKey = toolUseId ? `${factTermId}|${toolUseId}` : undefined;
      if (toolKey) {
        const best = bestCompletedFactByKey.get(toolKey);
        if (best && best.eventId !== fact.eventId) continue;
        if (emittedCompletedToolKeys.has(toolKey)) continue;
        emittedCompletedToolKeys.add(toolKey);
      }
      const requestedMeta = toolKey ? requestedMetaByToolUseId.get(toolKey) : undefined;
      const toolName = readStringPayload(fact.payload, ["toolName", "name"]) ?? "tool";
      const startedAt = requestedMeta?.startedAt ?? fact.occurredAt;
      const durationMs =
        Number.isFinite(Date.parse(fact.occurredAt)) && Number.isFinite(Date.parse(startedAt))
          ? Math.max(0, Date.parse(fact.occurredAt) - Date.parse(startedAt))
          : undefined;
      const command = readStringPayload(fact.payload, ["command"]) ?? requestedMeta?.command;
      const filePath =
        readStringPayload(fact.payload, ["filePath", "file_path", "path"]) ??
        requestedMeta?.filePath;
      const exitCode =
        readNumberPayload(fact.payload, ["exitCode", "exit_code"]) ??
        parseExitCodeFromCode(fact.result?.code);
      const rawStatus = mapResultStatus(fact.result?.status);
      const status: TrajectorySpanStatus =
        rawStatus !== "unknown"
          ? rawStatus
          : exitCode !== null
            ? exitCode === 0
              ? "succeeded"
              : "failed"
            : "unknown";
      const resultCode =
        fact.result?.code ?? (exitCode !== null ? `exit_code:${exitCode}` : undefined);
      const editedFiles =
        filePath && status !== "failed" && status !== "cancelled"
          ? [redactTrajectoryText(filePath, 200)]
          : undefined;
      const labelTarget = command ?? filePath;
      spans.push({
        spanId: `${TRAJECTORY_SPAN_ID_PREFIX}act_${fact.eventId}`,
        parentSpanId,
        trajectoryId,
        kind: "tool_exec",
        label: redactTrajectoryText(labelTarget ? `${toolName}: ${labelTarget}` : toolName, 120),
        ...(fact.actor.agent ? { agent: fact.actor.agent } : {}),
        terminalSessionId: factTermId,
        ...(fact.scope.threadId ? { threadId: fact.scope.threadId } : {}),
        startedAt,
        endedAt: fact.occurredAt,
        ...(durationMs !== undefined ? { durationMs } : {}),
        status,
        ...(resultCode ? { code: redactTrajectoryText(resultCode, 80) } : {}),
        details: {
          toolName: redactTrajectoryText(toolName, 80),
          ...(command ? { command: redactTrajectoryText(command, 140) } : {}),
          ...(exitCode !== null ? { exitCode } : {}),
          ...(editedFiles?.length ? { editedFiles } : {}),
        },
        pointer: { authority: "activity", locator: `activity://event/${fact.eventId}` },
      });
    } else if (fact.eventName === "agent.tool.requested") {
      const toolUseId = fact.scope.operationId ?? readStringPayload(fact.payload, ["toolUseId"]);
      const toolKey = toolUseId ? `${factTermId}|${toolUseId}` : undefined;
      if (toolKey) {
        if (completedToolKeys.has(toolKey) || seenRequestedToolKeys.has(toolKey)) continue;
        seenRequestedToolKeys.add(toolKey);
      }
      const toolName = readStringPayload(fact.payload, ["toolName", "name"]) ?? "tool";
      const command = readStringPayload(fact.payload, ["command"]);
      const filePath = readStringPayload(fact.payload, ["filePath", "file_path", "path"]);
      const labelTarget = command ?? filePath;
      spans.push({
        spanId: `${TRAJECTORY_SPAN_ID_PREFIX}act_${fact.eventId}`,
        parentSpanId,
        trajectoryId,
        kind: "tool_exec",
        label: redactTrajectoryText(labelTarget ? `${toolName}: ${labelTarget}` : toolName, 120),
        ...(fact.actor.agent ? { agent: fact.actor.agent } : {}),
        terminalSessionId: factTermId,
        ...(fact.scope.threadId ? { threadId: fact.scope.threadId } : {}),
        startedAt: fact.occurredAt,
        status: "running",
        ...(command ? { details: { command: redactTrajectoryText(command, 140) } } : {}),
        pointer: { authority: "activity", locator: `activity://event/${fact.eventId}` },
      });
    } else if (fact.eventName === "terminal.command.completed") {
      const command = readStringPayload(fact.payload, ["command", "argv"]) ?? "command";
      const exitCode =
        readNumberPayload(fact.payload, ["exitCode", "exit_code"]) ??
        parseExitCodeFromCode(fact.result?.code);
      spans.push({
        spanId: `${TRAJECTORY_SPAN_ID_PREFIX}act_${fact.eventId}`,
        parentSpanId,
        trajectoryId,
        kind: "tool_exec",
        label: redactTrajectoryText(command, 120),
        ...(fact.actor.agent ? { agent: fact.actor.agent } : {}),
        terminalSessionId: factTermId,
        startedAt: fact.occurredAt,
        endedAt: fact.occurredAt,
        status: mapResultStatus(fact.result?.status),
        ...(fact.result?.code ? { code: redactTrajectoryText(fact.result.code, 80) } : {}),
        details: { command: redactTrajectoryText(command, 140), exitCode },
        pointer: { authority: "activity", locator: `activity://event/${fact.eventId}` },
      });
    } else if (
      fact.eventName === "user.query.submit_requested" ||
      fact.eventName === "agent.response.observed" ||
      fact.eventName === "agent.thread.started" ||
      fact.eventName === "agent.thread.resumed"
    ) {
      const turnKey = `${fact.eventName}|${factTermId}|${fact.scope.threadId ?? ""}|${fact.scope.turnId ?? ""}`;
      const occurredMs = Date.parse(fact.occurredAt);
      const prevMs = lastTurnMsByKey.get(turnKey);
      if (
        prevMs !== undefined &&
        Number.isFinite(occurredMs) &&
        occurredMs - prevMs <= TURN_FACT_DEDUP_WINDOW_MS
      ) {
        continue;
      }
      if (Number.isFinite(occurredMs)) {
        lastTurnMsByKey.set(turnKey, occurredMs);
      }
      spans.push({
        spanId: `${TRAJECTORY_SPAN_ID_PREFIX}act_${fact.eventId}`,
        parentSpanId,
        trajectoryId,
        kind: "agent_turn",
        label: fact.eventName,
        ...(fact.actor.agent ? { agent: fact.actor.agent } : {}),
        terminalSessionId: factTermId,
        ...(fact.scope.threadId ? { threadId: fact.scope.threadId } : {}),
        startedAt: fact.occurredAt,
        endedAt: fact.occurredAt,
        status: fact.result ? mapResultStatus(fact.result.status) : "succeeded",
        pointer: { authority: "activity", locator: `activity://event/${fact.eventId}` },
      });
    } else if (
      fact.eventName === "browser.navigation.completed" ||
      fact.eventName === "browser.navigation.failed" ||
      fact.eventName === "browser.navigation.cancelled"
    ) {
      const to = readStringPayload(fact.payload, ["to"]) ?? "browser navigation";
      spans.push({
        spanId: `${TRAJECTORY_SPAN_ID_PREFIX}act_${fact.eventId}`,
        parentSpanId,
        trajectoryId,
        kind: "browser_nav",
        label: redactTrajectoryText(to, 140),
        ...(fact.actor.agent ? { agent: fact.actor.agent } : {}),
        terminalSessionId: factTermId,
        startedAt: fact.occurredAt,
        endedAt: fact.occurredAt,
        status: mapResultStatus(fact.result?.status),
        ...(fact.result?.code ? { code: redactTrajectoryText(fact.result.code, 80) } : {}),
        pointer: { authority: "activity", locator: `activity://event/${fact.eventId}` },
      });
    }
  }
  return spans;
}
