import { isQuickInputRunActive } from "./use-quick-input-background-runs";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ScheduledRun } from "@runweave/shared/scheduled-tasks";
import { Button } from "../../components/ui/button";
import {
  useScheduledApi,
  scheduledKeys,
  pollInterval,
  useRefreshTasks,
} from "./queries";
import { RequestError } from "./presentation";
import {
  parseScheduledStreamOutput,
  type StreamProgressItemStatus,
} from "./stream-output";

const MAX_DISPLAY_BUFFER_CHARS = 262144;

function statusDotClass(status: StreamProgressItemStatus): string {
  if (status === "running") return "bg-blue-500 animate-pulse";
  if (status === "error") return "bg-destructive";
  if (status === "warning") return "bg-amber-500";
  return "bg-emerald-500";
}

export function RunProgress({ run }: { run: ScheduledRun }) {
  const { api, scope } = useScheduledApi();
  const [cursor, setCursor] = useState<string | undefined>();
  const [text, setText] = useState("");
  const [truncatedHead, setTruncatedHead] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const consumed = useRef<unknown>(null);
  const active = isQuickInputRunActive(run);
  const refresh = useRefreshTasks();
  const toggleRaw = useMemoizedFn(() => {
    setShowRaw((prev) => !prev);
  });
  const confirmStop = useMemoizedFn(() => {
    if (
      window.confirm("停止本次运行？已经发生的文件或外部操作不会回滚。")
    )
      stop.mutate();
  });
  const output = useQuery({
    queryKey: [
      ...scheduledKeys.all(scope),
      "output",
      run.id,
      cursor,
      run.outputCursor,
      run.status,
    ],
    queryFn: ({ signal }) => api.output(run.id, cursor, signal),
    refetchInterval: active ? pollInterval : false,
    staleTime: 0,
    gcTime: 0,
  });
  useEffect(() => {
    if (!output.data || consumed.current === output.data) return;
    consumed.current = output.data;
    // Bounded display buffer; complete output remains owned by the Backend.
    if (output.data.text && output.data.nextCursor !== cursor) {
      const chunk = output.data.text;
      setText((current) => {
        const merged = current + chunk;
        if (merged.length > MAX_DISPLAY_BUFFER_CHARS) {
          setTruncatedHead(true);
          return merged.slice(-MAX_DISPLAY_BUFFER_CHARS);
        }
        return merged;
      });
    }
    if (output.data.nextCursor && output.data.nextCursor !== cursor)
      setCursor(output.data.nextCursor);
  }, [output.data, cursor]);
  const stop = useMutation({
    mutationFn: () => api.stop(run.id),
    onSettled: () => {
      void refresh();
    },
  });
  const parsedStream = useMemo(
    () => parseScheduledStreamOutput(text, { active, truncatedHead }),
    [text, active, truncatedHead],
  );
  const stopUnconfirmed =
    run.status === "stopping" &&
    run.terminalBinding?.error === "provider_stop_unconfirmed";
  return (
    <div className="mt-3 space-y-3">
      {parsedStream.isStreamJson ? (
        <div className="rounded-md bg-muted p-3 text-xs">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-2 text-muted-foreground">
            <span>
              {parsedStream.header ? `${parsedStream.header} · ` : ""}
              {parsedStream.finished
                ? `共 ${parsedStream.items.length} 条步骤（已结束）`
                : active
                  ? `已记录 ${parsedStream.items.length} 条步骤（执行中…）`
                  : `共 ${parsedStream.items.length} 条步骤`}
            </span>
            <button
              type="button"
              className="text-xs text-primary underline"
              onClick={toggleRaw}
            >
              {showRaw ? "返回可读步骤" : "查看原始日志"}
            </button>
          </div>
          {showRaw ? (
            <pre className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words">
              {text}
            </pre>
          ) : parsedStream.items.length === 0 ? (
            <p className="text-muted-foreground">
              {active ? "已启动，正在等待首个步骤输出…" : "暂无可展示步骤"}
            </p>
          ) : (
            <ol className="max-h-80 space-y-2 overflow-y-auto pr-1">
              {parsedStream.items.map((item) => (
                <li
                  key={item.key}
                  className={`rounded border px-2.5 py-2 ${
                    item.kind === "finish"
                      ? "border-primary/40 bg-background/80"
                      : item.kind === "error"
                        ? "border-destructive/40 bg-destructive/5"
                        : "border-border/50 bg-background/50"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex items-center gap-2 font-medium text-foreground">
                      <span
                        aria-hidden="true"
                        className={`inline-block h-2 w-2 shrink-0 rounded-full ${statusDotClass(item.status)}`}
                      />
                      <span>{item.title}</span>
                    </span>
                    {item.meta ? (
                      <span className="text-[11px] text-muted-foreground">
                        {item.meta}
                      </span>
                    ) : null}
                  </div>
                  {item.detail ? (
                    <p
                      className={`mt-1 whitespace-pre-wrap break-words text-muted-foreground ${
                        item.kind === "tool" ? "font-mono text-[11px]" : ""
                      }`}
                    >
                      {item.detail}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          )}
        </div>
      ) : (
        <pre className="max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">
          {text || (output.isPending ? "正在读取进度…" : "暂无输出")}
        </pre>
      )}
      <RequestError error={output.error ?? stop.error} />
      {stopUnconfirmed ? (
        <p className="text-xs text-orange-400">
          原终端停止尚未确认，可重试停止或直接关闭对应终端。
        </p>
      ) : null}
      {isQuickInputRunActive(run) ? (
        <Button
          variant="outline"
          size="sm"
          disabled={
            stop.isPending || (run.status === "stopping" && !stopUnconfirmed)
          }
          onClick={confirmStop}
        >
          {stop.isPending || (run.status === "stopping" && !stopUnconfirmed)
            ? "等待执行进程退出…"
            : stopUnconfirmed
              ? "重试停止"
              : "停止本次运行"}
        </Button>
      ) : null}
    </div>
  );
}
