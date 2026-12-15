export type StreamProgressItemKind = "tool" | "message" | "note" | "error" | "finish";
export type StreamProgressItemStatus = "running" | "done" | "warning" | "error";

export interface StreamProgressItem {
  key: string;
  kind: StreamProgressItemKind;
  title: string;
  detail?: string;
  meta?: string;
  status: StreamProgressItemStatus;
}

export interface ParsedScheduledStreamOutput {
  isStreamJson: boolean;
  header?: string;
  finished: boolean;
  items: StreamProgressItem[];
}

interface StreamParseAccumulator {
  recognizedJsonEvents: number;
  modelLabel: string;
  threadId: string;
  finished: boolean;
  pendingOutcome: { outcome: string; reason: string } | null;
  upsertItem: (item: StreamProgressItem) => void;
  resolveWaitingNote: () => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function formatSecondsBrief(seconds: number | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 60) return `${seconds >= 10 ? Math.round(seconds) : seconds.toFixed(1)}s`;
  const totalSec = Math.round(seconds);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function compactSingleLine(raw: string, maxLen = 220): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

const TOOL_LABELS: Readonly<Record<string, string>> = {
  run_command: "执行命令",
  command_execution: "执行命令",
  read_file: "读取文件",
  view_file: "读取文件",
  read_resource: "读取文件",
  write_file: "写入文件",
  write_to_file: "写入文件",
  edit_file: "修改文件",
  replace_file_content: "修改文件",
  multi_replace_file_content: "修改文件",
  sed_file: "修改文件",
  file_change: "修改文件",
  grep_search: "检索代码与目录",
  find_by_name: "检索代码与目录",
  list_dir: "检索代码与目录",
  list_resources: "检索代码与目录",
  invoke_subagent: "协同子智能体",
  send_message: "协同子智能体",
  manage_subagents: "协同子智能体",
  run_workflow: "协同子智能体",
  search_web: "检索网页",
  read_url_content: "检索网页",
};

function describeToolName(rawName: string): string {
  const name = rawName.trim().toLowerCase();
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  if (name.startsWith("browser_") || name.includes("browser")) return "操作浏览器";
  return rawName ? `调用 ${rawName}` : "执行工具";
}

function extractToolTarget(toolName: string, params: Record<string, unknown> | null): string {
  if (!params) return "";
  for (const key of ["CommandLine", "command", "cmd"]) {
    const val = params[key];
    if (typeof val === "string" && val.trim()) return compactSingleLine(val, 220);
  }
  for (const key of ["Path", "TargetFile", "path", "file_path"]) {
    const val = params[key];
    if (typeof val === "string" && val.trim()) {
      const start = typeof params.StartLine === "number" ? params.StartLine : undefined;
      const end = typeof params.EndLine === "number" ? params.EndLine : undefined;
      const range =
        start !== undefined && end !== undefined
          ? ` (L${start}-${end})`
          : start !== undefined
            ? ` (L${start}+)`
            : "";
      return `${val.trim()}${range}`;
    }
  }
  for (const key of ["query", "Query", "Pattern", "url", "Url", "Role"]) {
    const val = params[key];
    if (typeof val === "string" && val.trim()) return compactSingleLine(val, 180);
  }
  if (toolName) {
    for (const val of Object.values(params)) {
      if (typeof val === "string" && val.trim()) return compactSingleLine(val, 180);
    }
  }
  return "";
}

function extractToolExitCode(output: unknown): number | null {
  if (typeof output !== "string" || !output) return null;
  const match = /Command exited with code (\d+)/.exec(output);
  return match?.[1] ? Number.parseInt(match[1], 10) : null;
}

function parseStructuredOutcomeJson(text: string): { outcome: string; reason: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const obj = asRecord(JSON.parse(trimmed));
    if (!obj || typeof obj.outcome !== "string" || typeof obj.summary !== "string") return null;
    if (!["succeeded", "blocked", "failed"].includes(obj.outcome)) return null;
    return {
      outcome: obj.outcome,
      reason: typeof obj.reason === "string" ? obj.reason.trim() : "",
    };
  } catch {
    return null;
  }
}

function describeOutcomeLabel(outcome: string | undefined): {
  label: string;
  status: StreamProgressItemStatus;
} {
  if (outcome === "succeeded") return { label: "已完成", status: "done" };
  if (outcome === "blocked") return { label: "执行受阻", status: "warning" };
  if (outcome === "failed") return { label: "执行失败", status: "error" };
  return { label: "已结束", status: "done" };
}

function consumeAgyEvent(
  parsed: Record<string, unknown>,
  lineIndex: number,
  acc: StreamParseAccumulator,
): void {
  if (parsed.event === "init") {
    acc.recognizedJsonEvents += 1;
    if (typeof parsed.conversation_id === "string" && !acc.threadId) {
      acc.threadId = parsed.conversation_id;
    }
    const initObj = asRecord(parsed.init);
    if (typeof initObj?.model === "string" && !acc.modelLabel) {
      acc.modelLabel = initObj.model;
    }
    return;
  }

  if (parsed.event === "step_update") {
    const step = asRecord(parsed.step_update);
    if (!step) return;
    acc.recognizedJsonEvents += 1;
    if (typeof step.conversation_id === "string" && !acc.threadId) {
      acc.threadId = step.conversation_id;
    }
    const stepIdx = typeof step.step_index === "number" ? step.step_index : lineIndex;
    const stepType = typeof step.step_type === "string" ? step.step_type : "";
    const state = typeof step.state === "string" ? step.state : "";
    const duration = formatSecondsBrief(
      typeof step.duration_seconds === "number" ? step.duration_seconds : undefined,
    );
    if (state === "DONE") acc.resolveWaitingNote();

    if (stepType === "tool") {
      const toolInfo = asRecord(step.tool_info);
      const rawName =
        typeof step.tool_name === "string"
          ? step.tool_name
          : typeof toolInfo?.name === "string"
            ? toolInfo.name
            : "";
      const detail = extractToolTarget(rawName, asRecord(toolInfo?.parameters));
      const exitCode = extractToolExitCode(toolInfo?.output);
      const isRunning = state === "ACTIVE";
      const metaParts = [
        ...(isRunning ? ["进行中…"] : []),
        ...(duration ? [duration] : []),
        ...(exitCode !== null ? [`exit ${exitCode}`] : []),
      ];
      const status: StreamProgressItemStatus = isRunning
        ? "running"
        : state === "FAILED" || state === "ERROR"
          ? "error"
          : exitCode !== null && exitCode !== 0
            ? "warning"
            : "done";
      acc.upsertItem({
        key: `agy-step-${stepIdx}`,
        kind: "tool",
        title: describeToolName(rawName),
        ...(detail ? { detail } : {}),
        ...(metaParts.length > 0 ? { meta: metaParts.join(" · ") } : {}),
        status,
      });
      return;
    }

    if (stepType === "agent_response") {
      const delta = typeof step.text_delta === "string" ? step.text_delta.trim() : "";
      if (!delta) return;
      const structured = parseStructuredOutcomeJson(delta);
      if (structured) {
        acc.pendingOutcome = structured;
        return;
      }
      acc.upsertItem({
        key: `agy-msg-${stepIdx}`,
        kind: "message",
        title: "Agent 进展说明",
        detail: delta,
        ...(duration ? { meta: duration } : {}),
        status: "done",
      });
    }
    return;
  }

  if (parsed.event === "result") {
    acc.recognizedJsonEvents += 1;
    acc.resolveWaitingNote();
    acc.finished = true;
    const res = asRecord(parsed.result);
    if (typeof res?.conversation_id === "string" && !acc.threadId) {
      acc.threadId = res.conversation_id;
    }
    const duration = formatSecondsBrief(
      typeof res?.duration_seconds === "number" ? res.duration_seconds : undefined,
    );
    const structured = asRecord(res?.structured_output);
    const outcomeStr =
      typeof structured?.outcome === "string" ? structured.outcome : acc.pendingOutcome?.outcome;
    const reasonStr =
      typeof structured?.reason === "string" && structured.reason.trim()
        ? structured.reason.trim()
        : acc.pendingOutcome?.reason || "";
    const resStatus = typeof res?.status === "string" ? res.status : "";
    const { label, status } =
      resStatus && resStatus !== "SUCCESS" && !outcomeStr
        ? { label: `异常结束 (${resStatus})`, status: "error" as const }
        : describeOutcomeLabel(outcomeStr);
    acc.upsertItem({
      key: "stream-final-result",
      kind: "finish",
      title: `本轮执行已收尾 · 业务结论：${label}`,
      ...(reasonStr ? { detail: reasonStr } : {}),
      ...(duration ? { meta: `总耗时 ${duration}` } : {}),
      status,
    });
    acc.pendingOutcome = null;
  }
}

function consumeCodexEvent(
  parsed: Record<string, unknown>,
  lineIndex: number,
  acc: StreamParseAccumulator,
): void {
  const evType = String(parsed.type);
  if (evType === "thread.started") {
    acc.recognizedJsonEvents += 1;
    if (typeof parsed.thread_id === "string" && !acc.threadId) acc.threadId = parsed.thread_id;
    return;
  }
  if ((evType === "item.started" || evType === "item.completed") && asRecord(parsed.item)) {
    acc.recognizedJsonEvents += 1;
    const item = asRecord(parsed.item)!;
    const itemId = typeof item.id === "string" ? item.id : `codex-item-${lineIndex}`;
    const itemType = typeof item.type === "string" ? item.type : "";
    const done = evType === "item.completed";
    if (itemType === "reasoning") return;
    if (itemType === "command_execution") {
      const cmd = typeof item.command === "string" ? compactSingleLine(item.command, 220) : "";
      const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
      const meta = [...(!done ? ["进行中…"] : []), ...(exitCode !== null ? [`exit ${exitCode}`] : [])];
      acc.upsertItem({
        key: `codex-${itemId}`,
        kind: "tool",
        title: "执行命令",
        ...(cmd ? { detail: cmd } : {}),
        ...(meta.length > 0 ? { meta: meta.join(" · ") } : {}),
        status: !done ? "running" : exitCode !== null && exitCode !== 0 ? "warning" : "done",
      });
      return;
    }
    if (itemType === "file_change" && Array.isArray(item.changes)) {
      const paths = item.changes
        .map((c) => asRecord(c)?.path)
        .filter((p): p is string => typeof p === "string");
      acc.upsertItem({
        key: `codex-${itemId}`,
        kind: "tool",
        title: "修改文件",
        ...(paths.length > 0 ? { detail: compactSingleLine(paths.join(", "), 220) } : {}),
        status: done ? "done" : "running",
      });
      return;
    }
    if (itemType === "agent_message" && typeof item.text === "string") {
      const text = item.text.trim();
      if (!text) return;
      const structured = parseStructuredOutcomeJson(text);
      if (structured) {
        acc.pendingOutcome = structured;
        return;
      }
      acc.upsertItem({
        key: `codex-${itemId}`,
        kind: "message",
        title: "Agent 进展说明",
        detail: text,
        status: "done",
      });
      return;
    }
    if (itemType === "error") {
      acc.upsertItem({
        key: `codex-${itemId}`,
        kind: "error",
        title: "执行错误",
        detail: typeof item.message === "string" ? item.message : "provider_error",
        status: "error",
      });
      return;
    }
    if (itemType) {
      const title =
        itemType === "mcp_tool_call" && typeof item.tool === "string"
          ? `调用 ${item.tool}`
          : describeToolName(itemType);
      acc.upsertItem({ key: `codex-${itemId}`, kind: "tool", title, status: done ? "done" : "running" });
    }
    return;
  }
  if (evType === "turn.completed") {
    acc.recognizedJsonEvents += 1;
    acc.finished = true;
    const { label, status } = describeOutcomeLabel(acc.pendingOutcome?.outcome);
    acc.upsertItem({
      key: "stream-final-result",
      kind: "finish",
      title: `本轮执行已收尾 · 业务结论：${label}`,
      ...(acc.pendingOutcome?.reason ? { detail: acc.pendingOutcome.reason } : {}),
      status,
    });
    acc.pendingOutcome = null;
    return;
  }
  if (evType === "error" || evType === "turn.failed") {
    acc.recognizedJsonEvents += 1;
    const errMsg =
      typeof parsed.message === "string"
        ? parsed.message
        : typeof asRecord(parsed.error)?.message === "string"
          ? String(asRecord(parsed.error)!.message)
          : "执行异常中断";
    acc.upsertItem({ key: `codex-err-${lineIndex}`, kind: "error", title: "执行异常", detail: errMsg, status: "error" });
  }
}

export function parseScheduledStreamOutput(
  rawText: string,
  options?: { active?: boolean; truncatedHead?: boolean },
): ParsedScheduledStreamOutput {
  if (!rawText.trim()) return { isStreamJson: false, finished: false, items: [] };

  const endsWithNewline = /\r?\n$/.test(rawText);
  const rawLines = rawText.split(/\r?\n/);
  const items: StreamProgressItem[] = [];
  const indexByKey = new Map<string, number>();
  let activeWaitingNoteIdx: number | null = null;

  const acc: StreamParseAccumulator = {
    recognizedJsonEvents: 0,
    modelLabel: "",
    threadId: "",
    finished: false,
    pendingOutcome: null,
    upsertItem: (item) => {
      const existing = indexByKey.get(item.key);
      if (existing !== undefined) items[existing] = item;
      else {
        indexByKey.set(item.key, items.length);
        items.push(item);
      }
    },
    resolveWaitingNote: () => {
      if (activeWaitingNoteIdx !== null && items[activeWaitingNoteIdx]) {
        items[activeWaitingNoteIdx] = {
          ...items[activeWaitingNoteIdx]!,
          status: "done",
          meta: "后台命令已返回",
        };
        activeWaitingNoteIdx = null;
      }
    },
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    if (i === 0 && options?.truncatedHead && !trimmed.startsWith("{")) continue;
    if (i === rawLines.length - 1 && !endsWithNewline && options?.active && trimmed.startsWith("{")) {
      try { JSON.parse(trimmed); } catch { continue; }
    }

    if (!trimmed.startsWith("{")) {
      if (acc.recognizedJsonEvents > 0) {
        const waitMatch = /^root agent idle; waiting for (\d+) background task\(s\) to finish$/i.exec(trimmed);
        if (waitMatch?.[1]) {
          activeWaitingNoteIdx = items.length;
          acc.upsertItem({
            key: `wait-${i}`,
            kind: "note",
            title: `等待 ${waitMatch[1]} 个长耗时后台命令执行完成`,
            status: "running",
          });
          continue;
        }
        const agyErr = /AGY_ERROR:\s*(\{[^\r\n]+\})/.exec(trimmed);
        if (agyErr?.[1]) {
          try {
            const msg = asRecord(JSON.parse(agyErr[1]))?.short_error;
            acc.upsertItem({
              key: `err-${i}`,
              kind: "error",
              title: "执行通道报错",
              detail: typeof msg === "string" ? msg : trimmed,
              status: "error",
            });
            continue;
          } catch { /* fall through */ }
        }
        const isErr = /^error:/i.test(trimmed);
        acc.upsertItem({
          key: `raw-${i}`,
          kind: isErr ? "error" : "note",
          title: isErr ? "错误输出" : "运行日志",
          detail: compactSingleLine(trimmed, 240),
          status: isErr ? "error" : "done",
        });
      }
      continue;
    }

    let parsed: Record<string, unknown> | null = null;
    try { parsed = asRecord(JSON.parse(trimmed)); } catch { continue; }
    if (!parsed) continue;

    if (typeof parsed.event === "string") consumeAgyEvent(parsed, i, acc);
    else if (typeof parsed.type === "string") consumeCodexEvent(parsed, i, acc);
  }

  if (acc.pendingOutcome && !acc.finished) {
    const { label, status } = describeOutcomeLabel(acc.pendingOutcome.outcome);
    acc.upsertItem({
      key: "stream-pending-outcome",
      kind: "finish",
      title: `已提交业务结论：${label}`,
      ...(acc.pendingOutcome.reason ? { detail: acc.pendingOutcome.reason } : {}),
      status,
    });
  }

  if (acc.recognizedJsonEvents === 0) return { isStreamJson: false, finished: false, items: [] };
  const header = [
    ...(acc.modelLabel ? [`模型 ${acc.modelLabel}`] : []),
    ...(acc.threadId ? [`会话 ${acc.threadId.slice(0, 8)}`] : []),
  ].join(" · ");
  return {
    isStreamJson: true,
    ...(header ? { header } : {}),
    finished: acc.finished,
    items,
  };
}
