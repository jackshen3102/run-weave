import { useMemoizedFn } from "ahooks";
import { useState } from "react";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import type { CloseTerminalSessionChildSummary } from "@runweave/shared/terminal/task";
import { AlertTriangle, Hand, MessageCircle } from "lucide-react";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import {
  fetchTerminalSubtasks,
  selectLiveChildSubtaskSnapshots,
} from "../../../features/terminal/queries/tasks";
import { useTerminalWorkspaceQueryClient } from "../../../features/terminal/queries/workspace";
import { formatTerminalSessionName } from "../../../features/terminal/state/session-name";
import { useSubtaskUiStore } from "../../../features/terminal/state/subtask-ui-store";
import {
  useTerminalWorkspaceStore,
  type SessionPendingCloseState,
} from "../../../features/terminal/state/workspace-store";
import { HttpError } from "../../../services/http";
import {
  closeTerminalSessionWithChildren,
  deleteTerminalSession,
  listTerminalSessions,
} from "../../../services/terminal/sessions";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";

export function parseChangedChildrenFromDetails(
  details: unknown,
): CloseTerminalSessionChildSummary[] | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return null;
  }
  const currentChildren = (details as { currentChildren?: unknown }).currentChildren;
  if (!Array.isArray(currentChildren)) return null;
  const parsed: CloseTerminalSessionChildSummary[] = [];
  for (const item of currentChildren) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.taskId === "string" &&
      typeof rec.terminalSessionId === "string" &&
      (rec.control === "supervisor" || rec.control === "human")
    ) {
      parsed.push({
        taskId: rec.taskId,
        terminalSessionId: rec.terminalSessionId,
        control: rec.control,
        goal: typeof rec.goal === "string" ? rec.goal : rec.taskId,
        phase:
          typeof rec.phase === "string"
            ? (rec.phase as CloseTerminalSessionChildSummary["phase"])
            : "ready",
      });
    }
  }
  return parsed;
}

export function TerminalSessionCloseDialog({
  pendingClose,
  session,
}: {
  pendingClose: SessionPendingCloseState | null;
  session: TerminalSessionListItem | null;
}) {
  const { apiBase, token, onAuthExpired } = useTerminalRuntime();
  const { queryClient, scope } = useTerminalWorkspaceQueryClient();
  const setSessionPendingClose = useTerminalWorkspaceStore(
    (state) => state.setSessionPendingClose,
  );
  const showNotice = useSubtaskUiStore((state) => state.showNotice);
  const [submittingAction, setSubmittingAction] = useState<
    "unbind" | "close" | null
  >(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleCloseDialog = useMemoizedFn(() => {
    if (submittingAction) return;
    setErrorMessage(null);
    setSessionPendingClose(null);
  });

  const handleConfirmWithChildren = useMemoizedFn(
    async (mode: "unbind" | "close") => {
      if (!pendingClose || submittingAction) return;
      const hadChildren = pendingClose.children.length > 0;
      setSubmittingAction(mode);
      setErrorMessage(null);
      try {
        await closeTerminalSessionWithChildren(
          apiBase,
          token,
          pendingClose.terminalSessionId,
          {
            childSubtasks: mode,
            expectedChildren: pendingClose.children.map((child) => ({
              taskId: child.taskId,
              terminalSessionId: child.terminalSessionId,
              control: child.control,
            })),
          },
        );
        setSessionPendingClose(null);
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: terminalQueryKeys.sessions(scope),
          }),
          queryClient.invalidateQueries({
            queryKey: terminalQueryKeys.tasks(scope),
          }),
        ]);
        if (hadChildren) {
          showNotice({
            tone: "info",
            title:
              mode === "unbind"
                ? "已关闭父终端并解绑保留子终端"
                : "已一并关闭父终端与子任务终端",
          });
        }
      } catch (error) {
        if (error instanceof HttpError) {
          if (error.status === 401) {
            onAuthExpired?.();
            return;
          }
          if (error.status === 404 && error.code === "session_not_found") {
            setSessionPendingClose(null);
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.sessions(scope),
              }),
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.tasks(scope),
              }),
            ]);
            return;
          }
          const isUnsupportedCloseRoute =
            (error.status === 404 && error.code !== "session_not_found") ||
            error.status === 405 ||
            error.status === 501 ||
            (error.status === 503 && error.code === "terminal_task_unavailable");
          if (isUnsupportedCloseRoute && hadChildren) {
            setErrorMessage(
              "当前连接的后端版本暂不支持父子终端联动关闭，请升级后端后重试，或先手动处理子终端。",
            );
            return;
          }
          if (!hadChildren && isUnsupportedCloseRoute) {
            try {
              const liveTasks = await fetchTerminalSubtasks(
                queryClient,
                scope,
                apiBase,
                token,
              );
              const latestSessions = await queryClient.fetchQuery({
                queryKey: terminalQueryKeys.sessions(scope),
                queryFn: () => listTerminalSessions(apiBase, token),
                staleTime: 0,
                retry: false,
              });
              const liveChildren = selectLiveChildSubtaskSnapshots(
                liveTasks,
                latestSessions,
                pendingClose.terminalSessionId,
              );
              if (liveChildren.length > 0) {
                setSessionPendingClose((current) =>
                  current
                    ? {
                        ...current,
                        children: liveChildren,
                        changeWarning:
                          "子终端集合或人工接管状态已变化，请核对最新列表后重新确认。",
                      }
                    : null,
                );
                return;
              }
              await deleteTerminalSession(
                apiBase,
                token,
                pendingClose.terminalSessionId,
              );
            } catch (fallbackError) {
              if (
                !(fallbackError instanceof HttpError && fallbackError.status === 404)
              ) {
                if (fallbackError instanceof HttpError && fallbackError.status === 401) {
                  onAuthExpired?.();
                  return;
                }
                setErrorMessage(
                  fallbackError instanceof Error
                    ? fallbackError.message
                    : String(fallbackError),
                );
                return;
              }
            }
            setSessionPendingClose(null);
            await Promise.all([
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.sessions(scope),
              }),
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.tasks(scope),
              }),
            ]);
            return;
          }
          if (error.status === 409 && error.code === "child_subtasks_changed") {
            const latestChildren =
              parseChangedChildrenFromDetails(error.details) ??
              pendingClose.children;
            setSessionPendingClose((current) =>
              current
                ? {
                    ...current,
                    children: latestChildren,
                    changeWarning:
                      "子终端集合或人工接管状态已变化，请核对最新列表后重新确认。",
                  }
                : null,
            );
            void queryClient.invalidateQueries({
              queryKey: terminalQueryKeys.tasks(scope),
            });
            void queryClient.invalidateQueries({
              queryKey: terminalQueryKeys.sessions(scope),
            });
            return;
          }
          setErrorMessage(error.message);
          return;
        }
        setErrorMessage(error instanceof Error ? error.message : String(error));
      } finally {
        setSubmittingAction(null);
      }
    },
  );

  if (!pendingClose) {
    return null;
  }

  const displayName = session
    ? formatTerminalSessionName({
        alias: session.alias,
        cwd: session.cwd,
        activeCommand: session.activeCommand,
      })
    : pendingClose.terminalSessionId;
  const hasChildren = pendingClose.children.length > 0;
  const humanChildren = pendingClose.children.filter(
    (child) => child.control === "human",
  );

  return (
    <Dialog
      open={Boolean(pendingClose)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleCloseDialog();
      }}
    >
      <DialogContent
        data-testid="terminal-session-close-dialog"
        className="max-w-lg border-slate-700 bg-slate-950 text-slate-100"
      >
        <DialogHeader>
          <DialogTitle>
            {hasChildren
              ? `关闭带 ${pendingClose.children.length} 个存活子终端的父终端？`
              : pendingClose.hasActiveSideChat
                ? "关闭终端和旁聊？"
                : "关闭终端？"}
          </DialogTitle>
          <DialogDescription className="text-slate-400">
            目标终端：{displayName}
          </DialogDescription>
        </DialogHeader>

        {pendingClose.hasActiveSideChat ? (
          <div className="flex items-start gap-2 rounded-md border border-violet-700/60 bg-violet-950/40 px-3 py-2 text-xs text-violet-200">
            <MessageCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>
              关闭整个终端会同时结束关联的活跃旁聊，旁聊历史记录会保留。
            </span>
          </div>
        ) : null}

        {pendingClose.changeWarning ? (
          <div
            role="alert"
            data-testid="session-close-children-changed-warning"
            className="flex items-start gap-2 rounded-md border border-amber-500/60 bg-amber-950/50 px-3 py-2 text-xs text-amber-200"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <span>{pendingClose.changeWarning}</span>
          </div>
        ) : null}

        {hasChildren ? (
          <div className="flex flex-col gap-2 text-xs">
            {humanChildren.length > 0 ? (
              <div
                data-testid="session-close-human-warning"
                className="flex items-start gap-2 rounded-md border border-rose-600/60 bg-rose-950/40 px-3 py-2 text-rose-200"
              >
                <Hand className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                <span>
                  含 {humanChildren.length} 个已被人工接管的子终端（
                  {humanChildren.map((child) => child.goal).join("、")}
                  ），一并关闭会直接终止其中的人工会话。
                </span>
              </div>
            ) : null}

            <div className="flex max-h-52 flex-col gap-1 overflow-y-auto rounded-md border border-slate-800 bg-slate-900/60 p-2">
              {pendingClose.children.map((child) => (
                <div
                  key={child.taskId}
                  data-testid={`session-close-child-${child.terminalSessionId}`}
                  className="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-slate-200 odd:bg-slate-900/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{child.goal}</div>
                    <div className="truncate font-mono text-[10px] text-slate-400">
                      {child.taskId} · {child.terminalSessionId}
                    </div>
                  </div>
                  <span
                    className={[
                      "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                      child.control === "human"
                        ? "bg-amber-500/20 text-amber-200"
                        : "bg-slate-800 text-slate-300",
                    ].join(" ")}
                  >
                    {child.control === "human" ? "人工接管" : "自动托管"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {errorMessage ? (
          <p
            role="alert"
            className="rounded-md border border-rose-800 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
          >
            {errorMessage}
          </p>
        ) : null}

        <DialogFooter className="flex-wrap gap-2 sm:justify-end">
          <Button
            type="button"
            variant="ghost"
            disabled={Boolean(submittingAction)}
            onClick={handleCloseDialog}
          >
            取消
          </Button>
          {hasChildren ? (
            <>
              <Button
                type="button"
                variant="outline"
                data-testid="session-close-unbind-button"
                disabled={Boolean(submittingAction)}
                onClick={() => void handleConfirmWithChildren("unbind")}
              >
                {submittingAction === "unbind"
                  ? "正在解绑并关闭…"
                  : "解绑保留子终端（仅关父终端）"}
              </Button>
              <Button
                type="button"
                variant="destructive"
                data-testid="session-close-cascade-button"
                disabled={Boolean(submittingAction)}
                onClick={() => void handleConfirmWithChildren("close")}
              >
                {submittingAction === "close"
                  ? "正在关闭…"
                  : `一并关闭父终端与 ${pendingClose.children.length} 个子终端`}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="destructive"
              data-testid="session-close-plain-confirm-button"
              disabled={Boolean(submittingAction)}
              onClick={() => void handleConfirmWithChildren("unbind")}
            >
              {submittingAction ? "正在关闭…" : "关闭终端"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
