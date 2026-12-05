import type {
  AtifTrajectoryExport,
  AtifTrajectoryStep,
  TrajectorySpan,
  TrajectoryTree,
} from "@runweave/shared/trajectory";
import { redactTrajectoryText } from "./redaction";

function spanSource(span: TrajectorySpan): AtifTrajectoryStep["source"] {
  if (span.kind === "tool_exec") return "tool";
  if (span.kind === "agent_turn" || span.kind === "subtask" || span.kind === "code_review") {
    return "agent";
  }
  if (span.kind === "root_terminal" || span.kind === "browser_nav") {
    return "user";
  }
  return "system";
}

function toAtifStep(span: TrajectorySpan, stepId: number): AtifTrajectoryStep {
  return {
    step_id: stepId,
    span_id: span.spanId,
    ...(span.parentSpanId ? { parent_span_id: span.parentSpanId } : {}),
    kind: span.kind,
    timestamp: span.startedAt,
    ...(span.endedAt ? { ended_at: span.endedAt } : {}),
    ...(span.durationMs !== undefined ? { duration_ms: span.durationMs } : {}),
    source: spanSource(span),
    ...(span.agent ? { agent: redactTrajectoryText(span.agent, 64) } : {}),
    ...(span.terminalSessionId ? { terminal_session_id: span.terminalSessionId } : {}),
    ...(span.threadId ? { thread_id: span.threadId } : {}),
    label: redactTrajectoryText(span.label, 200),
    status: span.status,
    ...(span.code ? { code: redactTrajectoryText(span.code, 100) } : {}),
    ...(span.metrics ? { metrics: { ...span.metrics } } : {}),
    raw_pointer: {
      authority: span.pointer.authority,
      locator: redactTrajectoryText(span.pointer.locator, 256),
      ...(span.pointer.digest ? { digest: span.pointer.digest } : {}),
    },
  };
}

function computeDurationMs(spans: readonly TrajectorySpan[], fallbackStart?: string, fallbackEnd?: string): number {
  let minMs = fallbackStart ? Date.parse(fallbackStart) : Number.POSITIVE_INFINITY;
  let maxMs = fallbackEnd ? Date.parse(fallbackEnd) : Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(minMs)) minMs = Number.POSITIVE_INFINITY;
  if (!Number.isFinite(maxMs)) maxMs = Number.NEGATIVE_INFINITY;
  for (const span of spans) {
    const start = Date.parse(span.startedAt);
    if (Number.isFinite(start) && start < minMs) minMs = start;
    const end = Date.parse(span.endedAt ?? span.startedAt);
    if (Number.isFinite(end) && end > maxMs) maxMs = end;
  }
  if (!Number.isFinite(minMs) || !Number.isFinite(maxMs) || maxMs < minMs) {
    return 0;
  }
  return Math.round(maxMs - minMs);
}

function countMetrics(spans: readonly TrajectorySpan[], terminalIds: ReadonlySet<string>, durationMs: number) {
  let toolCalls = 0;
  let toolFailures = 0;
  let subtaskCount = 0;
  let reviewCount = 0;
  for (const span of spans) {
    if (span.kind === "tool_exec") {
      toolCalls += 1;
      if (span.status === "failed") toolFailures += 1;
    } else if (span.kind === "subtask") {
      subtaskCount += 1;
    } else if (span.kind === "code_review") {
      reviewCount += 1;
    }
  }
  return {
    total_steps: spans.length,
    total_spans: spans.length,
    terminal_count: terminalIds.size,
    tool_calls: toolCalls,
    tool_failures: toolFailures,
    subtask_count: subtaskCount,
    review_count: reviewCount,
    duration_ms: durationMs,
  };
}

export function exportTrajectoryAsAtif(tree: TrajectoryTree): AtifTrajectoryExport {
  const rootTerminalId = tree.rootTerminalSessionId;
  const spansByTerminal = new Map<string, TrajectorySpan[]>();
  const subagentDescriptors = new Map<
    string,
    {
      terminalSessionId: string;
      agentName: string;
      threadId?: string;
      parentSpan: TrajectorySpan;
    }
  >();

  for (const span of tree.spans) {
    if (
      (span.kind === "subtask" || span.kind === "code_review") &&
      span.terminalSessionId &&
      span.terminalSessionId !== rootTerminalId
    ) {
      if (!subagentDescriptors.has(span.terminalSessionId)) {
        subagentDescriptors.set(span.terminalSessionId, {
          terminalSessionId: span.terminalSessionId,
          agentName: span.agent || (span.kind === "code_review" ? "reviewer" : "subtask"),
          threadId: span.threadId,
          parentSpan: span,
        });
      }
    }
    const bucketKey = span.terminalSessionId ?? rootTerminalId;
    const list = spansByTerminal.get(bucketKey) ?? [];
    list.push(span);
    spansByTerminal.set(bucketKey, list);
  }

  const subagentTerminalIds = new Set(subagentDescriptors.keys());
  const rootSpans = tree.spans.filter(
    (span) =>
      !span.terminalSessionId ||
      span.terminalSessionId === rootTerminalId ||
      !subagentTerminalIds.has(span.terminalSessionId) ||
      span.kind === "subtask" ||
      span.kind === "code_review",
  );

  const rootAgentSpan = rootSpans.find((span) => span.agent);
  const rootThreadSpan = rootSpans.find((span) => span.threadId);

  const subagentTrajectories: AtifTrajectoryExport[] = [];
  for (const [childTerminalId, desc] of subagentDescriptors.entries()) {
    const childSpans = (spansByTerminal.get(childTerminalId) ?? []).filter(
      (span) => span !== desc.parentSpan,
    );
    const orderedChildSpans = [desc.parentSpan, ...childSpans];
    const childSteps = orderedChildSpans.map((span, idx) => toAtifStep(span, idx + 1));
    const childDurationMs = computeDurationMs(orderedChildSpans);
    const childThread =
      desc.threadId ?? orderedChildSpans.find((span) => span.threadId)?.threadId;
    subagentTrajectories.push({
      schema_version: "ATIF-v1.8-runweave-lite",
      session_id: childTerminalId,
      trajectory_id: redactTrajectoryText(tree.trajectoryId, 128),
      agent: {
        name: redactTrajectoryText(desc.agentName, 64),
        terminal_session_id: childTerminalId,
        ...(childThread ? { thread_id: childThread } : {}),
      },
      steps: childSteps,
      subagent_trajectories: [],
      final_metrics: countMetrics(
        orderedChildSpans,
        new Set([childTerminalId]),
        childDurationMs,
      ),
    });
  }

  const allTerminalIds = new Set<string>([rootTerminalId]);
  for (const span of tree.spans) {
    if (span.terminalSessionId) allTerminalIds.add(span.terminalSessionId);
  }

  const rootSteps = rootSpans.map((span, idx) => toAtifStep(span, idx + 1));
  const totalDurationMs = computeDurationMs(tree.spans, tree.createdAt, tree.updatedAt);

  return {
    schema_version: "ATIF-v1.8-runweave-lite",
    session_id: rootTerminalId,
    trajectory_id: redactTrajectoryText(tree.trajectoryId, 128),
    agent: {
      name: redactTrajectoryText(rootAgentSpan?.agent ?? "runweave", 64),
      terminal_session_id: rootTerminalId,
      ...(rootThreadSpan?.threadId ? { thread_id: rootThreadSpan.threadId } : {}),
    },
    steps: rootSteps,
    subagent_trajectories: subagentTrajectories,
    final_metrics: {
      ...countMetrics(tree.spans, allTerminalIds, totalDurationMs),
      total_steps: rootSteps.length,
      total_spans: tree.spans.length,
    },
  };
}
