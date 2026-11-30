import { useState } from "react";
import { useMemoizedFn } from "ahooks";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  RefreshCw,
  Terminal,
  XCircle,
} from "lucide-react";
import type {
  ChangePrWatchRequest,
  PrWatchCheckItem,
  PrWatchCheckLogResponse,
  PrWatchChecksResponse,
  PrWatchResponse,
  StartPrWatchRequest,
} from "@runweave/shared/pr-watch";
import { useTerminalPromptInsertionStore } from "../../features/terminal/input/prompt-store";
import { useTerminalRuntime } from "../../features/terminal/queries/provider";
import { useTerminalWorkspaceStore } from "../../features/terminal/state/workspace-store";
import { requestJson, requestVoid } from "../../services/http";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "../ui/sheet";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

const status = {
  watching: "值守中",
  paused: "已暂停",
  settled: "已结束",
  error: "请检查投递",
};

const checkStatusLabel: Record<PrWatchCheckItem["bucket"], string> = {
  passed: "已通过",
  pending: "运行中",
  failed: "失败",
};

export function TerminalPrWatch({ sessionId }: { sessionId: string }) {
  const { apiBase, token, scope } = useTerminalRuntime();
  const client = useQueryClient();
  const key = ["pr-watch", scope, sessionId];
  const path = `/api/terminal/session/${encodeURIComponent(sessionId)}/pr-watch`;
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  const [open, setOpen] = useState(false);
  const [ref, setRef] = useState("");
  const [sendingCheckId, setSendingCheckId] = useState<string | null>(null);
  const [fetchedLog, setFetchedLog] = useState<PrWatchCheckLogResponse | null>(
    null,
  );
  const [injectStatus, setInjectStatus] = useState<{
    kind: "success" | "fallback" | "error";
    message: string;
  } | null>(null);
  const [copiedFallback, setCopiedFallback] = useState(false);

  const state = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      requestJson<PrWatchResponse>(apiBase, path, { headers, signal }),
    refetchInterval: open ? 5000 : 15000,
    retry: false,
  });
  const watch = state.data?.watch;
  const detection = useQuery({
    queryKey: [...key, "candidate"],
    queryFn: ({ signal }) =>
      requestJson<PrWatchResponse>(apiBase, path + "?detect=true", {
        headers,
        signal,
      }),
    enabled: open && state.isSuccess && !watch,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const candidate = detection.data?.candidatePr;
  const checksQuery = useQuery({
    queryKey: [...key, "checks", watch?.prNumber ?? candidate?.prNumber ?? "auto"],
    queryFn: ({ signal }) =>
      requestJson<PrWatchChecksResponse>(apiBase, `${path}/checks`, {
        headers,
        signal,
      }),
    enabled: open && Boolean(watch || candidate),
    refetchInterval: open ? 15000 : false,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const edit = useMutation({
    mutationFn: async ({
      method,
      body,
    }: {
      method: string;
      body?: StartPrWatchRequest | ChangePrWatchRequest;
    }) => {
      if (method === "DELETE")
        return requestVoid(apiBase, path, { method, headers });
      return requestJson<PrWatchResponse>(apiBase, path, {
        method,
        headers,
        body: JSON.stringify(body),
      });
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });

  const change = useMemoizedFn((action: ChangePrWatchRequest["action"]) => {
    if (watch)
      edit.mutate({
        method: "PATCH",
        body: {
          action,
          expectedRevision: watch.revision,
          expectedInputVersion: state.data?.inputVersion,
        },
      });
  });

  const enable = useMemoizedFn(() => {
    const selection = ref.trim();
    edit.mutate({
      method: "POST",
      body: {
        operationId: crypto.randomUUID(),
        ...(selection.startsWith("https://")
          ? { prUrl: selection }
          : selection
            ? { prNumber: Number(selection) }
            : { prUrl: candidate?.prUrl }),
      },
    });
  });

  const sendFailedCheckToTerminal = useMemoizedFn(
    async (check: PrWatchCheckItem) => {
      if (sendingCheckId) return;
      setSendingCheckId(check.id);
      setInjectStatus(null);
      setCopiedFallback(false);
      try {
        const result = await requestJson<PrWatchCheckLogResponse>(
          apiBase,
          `${path}/check-log`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ checkId: check.id }),
          },
        );
        setFetchedLog(result);
        const workspaceState = useTerminalWorkspaceStore.getState();
        const panelId =
          workspaceState.activePanelIdBySessionId[sessionId] ??
          workspaceState.panelWorkspaceBySessionId[sessionId]?.activePanelId ??
          null;
        useTerminalPromptInsertionStore
          .getState()
          .requestInsertion(
            sessionId,
            result.draftText,
            { destination: "composer", panelId, scope },
            (outcome) => {
              if (outcome === "inserted") {
                setInjectStatus({
                  kind: "success",
                  message:
                    "已将失败日志填入当前终端草稿框（保留原草稿，请确认后发送）。",
                });
              } else {
                setInjectStatus({
                  kind: "fallback",
                  message:
                    "当前终端未处于受支持的 Agent 浮层输入框状态，未静默写入；可点击下方「复制日志」。",
                });
              }
            },
          );
      } catch (error) {
        setInjectStatus({
          kind: "error",
          message:
            error instanceof Error ? error.message : "拉取失败 CI 日志失败。",
        });
      } finally {
        setSendingCheckId(null);
      }
    },
  );

  const copyFetchedLog = useMemoizedFn(async () => {
    if (!fetchedLog?.draftText) return;
    try {
      await navigator.clipboard.writeText(fetchedLog.draftText);
      setCopiedFallback(true);
    } catch {
      setInjectStatus({
        kind: "error",
        message: "复制到剪贴板失败，请手动选中下方日志。",
      });
    }
  });

  const checks = checksQuery.data?.checks ?? [];
  const failedCount = checks.filter((item) => item.bucket === "failed").length;
  const pendingCount = checks.filter((item) => item.bucket === "pending").length;
  const passedCount = checks.filter((item) => item.bucket === "passed").length;
  const displayedPr = checksQuery.data?.pr ?? watch ?? candidate ?? null;

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger className="border-b border-slate-800 px-3 py-1 text-left text-xs">
        PR 值守{watch && ` · #${watch.prNumber} · ${status[watch.status]}`}
      </SheetTrigger>
      <SheetContent
        className="flex w-full max-w-md flex-col gap-4 overflow-y-auto"
        aria-describedby={undefined}
      >
        <SheetTitle>
          PR 值守{displayedPr ? ` · #${displayedPr.prNumber}` : ""}
        </SheetTitle>
        {watch ? (
          <div className="space-y-3 rounded-lg border border-border/70 p-3 text-sm">
            <p className="font-medium">
              {watch.repoNameWithOwner} #{watch.prNumber} · {watch.prTitle}
            </p>
            <p className="text-xs text-muted-foreground">
              {status[watch.status]} · 纯评论唤醒 {watch.commentWakeCount}/10 ·
              连续读取失败 {watch.consecutiveReadFailures}/8
            </p>
            {watch.lastSummary && (
              <p className="text-xs text-muted-foreground">
                {watch.lastSummary}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {watch.status === "watching" && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={edit.isPending}
                  onClick={() => change("pause")}
                >
                  暂停值守
                </Button>
              )}
              {((watch.status === "paused" &&
                watch.pauseReason !== "thread_changed") ||
                watch.status === "error") && (
                <Button
                  size="sm"
                  disabled={edit.isPending}
                  onClick={() =>
                    change(
                      watch.pauseReason === "draft_unconfirmed"
                        ? "confirm_empty_draft_and_deliver"
                        : "resume",
                    )
                  }
                >
                  {watch.pauseReason === "draft_unconfirmed"
                    ? "确认输入框为空并发送"
                    : watch.status === "error"
                      ? "已核实面板，恢复值守"
                      : "恢复值守"}
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={edit.isPending}
                onClick={() => edit.mutate({ method: "DELETE" })}
              >
                关闭值守
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 rounded-lg border border-border/70 p-3 text-sm">
            {candidate && (
              <p className="text-xs text-muted-foreground">
                当前分支 · #{candidate.prNumber} {candidate.prTitle}
              </p>
            )}
            <label className="block space-y-1 text-xs">
              <span>同仓库 PR 编号或 URL</span>
              <Input
                value={ref}
                onChange={(e) => setRef(e.target.value)}
                placeholder={candidate ? String(candidate.prNumber) : "42"}
              />
            </label>
            <Button
              size="sm"
              disabled={edit.isPending || (!ref.trim() && !candidate)}
              onClick={enable}
            >
              开启值守
            </Button>
          </div>
        )}

        {displayedPr && (
          <section
            className="space-y-2.5 rounded-lg border border-border/70 p-3"
            aria-label="PR CI Checks"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">CI Checks</h3>
                <p className="text-xs text-muted-foreground">
                  {checksQuery.isLoading
                    ? "正在读取 Check 状态…"
                    : checks.length === 0
                      ? "暂无 Check 记录"
                      : `${failedCount} 失败 · ${pendingCount} 运行中 · ${passedCount} 通过`}
                </p>
              </div>
              <Button
                size="sm"
                variant="ghost"
                disabled={checksQuery.isFetching}
                onClick={() => void checksQuery.refetch()}
              >
                <RefreshCw
                  className={`mr-1 h-3.5 w-3.5 ${checksQuery.isFetching ? "animate-spin" : ""}`}
                />
                刷新
              </Button>
            </div>

            {checks.length > 0 && (
              <ul className="space-y-2">
                {checks.map((check) => {
                  const isFailed = check.bucket === "failed";
                  const isPending = check.bucket === "pending";
                  const busy = sendingCheckId === check.id;
                  return (
                    <li
                      key={check.id}
                      data-pr-check-bucket={check.bucket}
                      className="space-y-2 rounded-md border border-border/60 bg-background/60 p-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5 font-medium">
                          {isFailed ? (
                            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                          ) : isPending ? (
                            <Clock className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                          ) : (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                          )}
                          <span className="truncate" title={check.name}>
                            {check.name}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          <span
                            className={
                              isFailed
                                ? "text-rose-400"
                                : isPending
                                  ? "text-amber-400"
                                  : "text-emerald-400"
                            }
                          >
                            {checkStatusLabel[check.bucket]}
                          </span>
                          {check.url && (
                            <a
                              href={check.url}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`打开 ${check.name} 详情`}
                              className="text-muted-foreground hover:text-foreground"
                            >
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                        </span>
                      </div>

                      {isFailed && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 w-full justify-center gap-1.5 text-xs"
                          disabled={sendingCheckId !== null}
                          onClick={() => void sendFailedCheckToTerminal(check)}
                        >
                          <Terminal className="h-3.5 w-3.5" />
                          {busy ? "拉取失败日志中…" : "发送到终端"}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {injectStatus && (
              <p
                role={injectStatus.kind === "error" ? "alert" : "status"}
                className={
                  injectStatus.kind === "error"
                    ? "text-xs text-destructive"
                    : injectStatus.kind === "fallback"
                      ? "text-xs text-amber-500"
                      : "text-xs text-emerald-500"
                }
              >
                {injectStatus.message}
              </p>
            )}

            {fetchedLog && (
              <div className="space-y-1.5 rounded-md border border-border/70 bg-muted/30 p-2.5">
                <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="truncate font-medium text-foreground">
                    {fetchedLog.checkName}
                    {fetchedLog.truncated ? "（已截断末尾 ≤ 8KB）" : ""}
                  </span>
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 hover:bg-muted hover:text-foreground"
                    onClick={() => void copyFetchedLog()}
                  >
                    <Copy className="h-3 w-3" />
                    {copiedFallback ? "已复制" : "复制日志"}
                  </button>
                </div>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-950 p-2 font-mono text-[11px] leading-4 text-slate-200">
                  {fetchedLog.log || fetchedLog.draftText}
                </pre>
              </div>
            )}
          </section>
        )}

        {(edit.error ||
          state.error ||
          checksQuery.error ||
          (!watch && detection.error)) && (
          <p role="alert" className="text-xs text-destructive">
            {
              (edit.error ??
                state.error ??
                checksQuery.error ??
                detection.error)?.message
            }
          </p>
        )}
      </SheetContent>
    </Sheet>
  );
}
