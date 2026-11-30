import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import { Undo2 } from "lucide-react";
import { createPortal } from "react-dom";
import { formatShortcutCombo } from "../../../features/keyboard/bindings";
import { hasKeyboardOverlay } from "../../../features/keyboard/overlay-stack";
import {
  isEditableFocusTarget,
  isTerminalFocusTarget,
  useGlobalShortcuts,
} from "../../../features/keyboard/use-global-shortcuts";
import { hasPresentModalOverlay } from "../../../features/overlay/registry";
import { useOverlayRef } from "../../../features/overlay/use-overlay-ref";
import { removeRecentTerminalProjectContext } from "../../../features/terminal/input/recent-selection";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import {
  EMPTY_TERMINAL_SESSIONS,
  useTerminalSessionsQuery,
  useTerminalWorkspaceQueryClient,
} from "../../../features/terminal/queries/workspace";
import {
  EMPTY_PENDING_BATCHES,
  makeSidebarSelectionKey,
  useSidebarViewStore,
  type PendingCleanupBatch,
} from "../../../features/terminal/state/sidebar-view-store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { HttpError } from "../../../services/http";
import {
  deleteTerminalSession,
  deleteTerminalWorktree,
} from "../../../services/terminal/index";
import { StatusNotice } from "../../status-notice";

function formatBatchSummary(batch: PendingCleanupBatch): string {
  const total = batch.items.length;
  if (batch.kind === "worktree") {
    if (total === 1) {
      return `已清理 1 个已合并 Worktree（${batch.items[0]!.label}）`;
    }
    return `已清理 ${total} 个已合并 Worktree`;
  }
  if (batch.kind === "terminal") {
    if (total === 1) {
      return `已关闭 1 个空闲终端（${batch.items[0]!.label}）`;
    }
    return `已关闭 ${total} 个空闲终端`;
  }
  const wtCount = batch.items.filter((item) => item.kind === "worktree").length;
  const termCount = total - wtCount;
  return `已清理 ${wtCount} 个 Worktree 与 ${termCount} 个空闲终端`;
}

export function CleanupUndoToast() {
  const { apiBase, onAuthExpired, scope, token } = useTerminalRuntime();
  const { queryClient } = useTerminalWorkspaceQueryClient();
  const sessions = useTerminalSessionsQuery().data ?? EMPTY_TERMINAL_SESSIONS;
  const removeProjectPreview = useTerminalPreviewStore(
    (state) => state.removeProjectPreview,
  );
  const pendingBatches = useSidebarViewStore(
    (state) => state.pendingBatchesByScope[scope] ?? EMPTY_PENDING_BATCHES,
  );
  const flushQueueCount = useSidebarViewStore(
    (state) => state.flushQueueByScope[scope]?.length ?? 0,
  );
  const activeBatch = pendingBatches[pendingBatches.length - 1] ?? null;

  const [progress, setProgress] = useState(1);
  const [commitFailure, setCommitFailure] = useState<{
    key: string;
    message: string;
  } | null>(null);

  const overlayRef = useOverlayRef<HTMLDivElement>(
    undefined,
    "intersection",
    Boolean(activeBatch),
  );

  const runtime = { apiBase, token, scope, onAuthExpired };
  const runtimeRef = useRef(runtime);
  useEffect(() => {
    runtimeRef.current = runtime;
  });

  const mountedScope = useRef<string | null>(null);
  const commitBatch = useMemoizedFn(
    async (
      batch: PendingCleanupBatch,
      options?: { keepalive?: boolean; runtime?: typeof runtime },
    ): Promise<void> => {
      const target = options?.runtime ?? runtimeRef.current;
      const batchScope = batch.scope;
      if (target.scope !== batchScope) return;
      const batchKeys = batch.items.map((item) =>
        makeSidebarSelectionKey(item.kind, item.id),
      );
      const affectedParents = new Set<string>();
      const failedReasons: string[] = [];
      const warningMessages: string[] = [];
      let authExpired = false;

      try {
        for (const item of batch.items) {
          if (item.kind === "worktree") {
            const parentProjectId = item.parentProjectId;
            if (!parentProjectId) {
              failedReasons.push(`${item.label}：缺少所属项目 ID`);
              continue;
            }
            affectedParents.add(parentProjectId);
            try {
              const result = await deleteTerminalWorktree(
                target.apiBase,
                target.token,
                parentProjectId,
                item.id,
                { keepalive: options?.keepalive },
              );
              if (!options?.keepalive) {
                removeProjectPreview(item.id);
                removeRecentTerminalProjectContext(
                  batchScope,
                  parentProjectId,
                  item.id,
                );
                queryClient.removeQueries({
                  queryKey: terminalQueryKeys.preview(batchScope, item.id),
                });
                const workspaceState = useTerminalWorkspaceStore.getState();
                if (runtimeRef.current.scope === batchScope && workspaceState.activeProjectId === item.id) {
                  const parentSession = sessions.find(
                    (session) => session.projectId === parentProjectId,
                  );
                  workspaceState.selectProjectContext(
                    parentProjectId,
                    parentProjectId,
                    parentSession?.terminalSessionId ?? null,
                  );
                }
                if (result.cleanupWarnings.length > 0) {
                  warningMessages.push(
                    `${item.label}：${result.cleanupWarnings
                      .map(
                        (warning) =>
                          `${warning.devSessionId ?? "Dev Session"}（${warning.message}）`,
                      )
                      .join("；")}`,
                  );
                }
              }
            } catch (error) {
              if (error instanceof HttpError && error.status === 401) {
                authExpired = true;
                break;
              }
              failedReasons.push(
                `${item.label}：${error instanceof Error ? error.message : String(error)}`,
              );
            }
          } else {
            try {
              await deleteTerminalSession(target.apiBase, target.token, item.id, {
                keepalive: options?.keepalive,
              });
            } catch (error) {
              if (error instanceof HttpError && error.status === 401) {
                authExpired = true;
                break;
              }
              failedReasons.push(
                `${item.label}：${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
      } finally {
        if (!options?.keepalive) {
          if (authExpired && runtimeRef.current.scope === batchScope) {
            target.onAuthExpired?.();
          }
          const invalidations: Array<Promise<unknown>> = [
            queryClient.invalidateQueries({
              queryKey: terminalQueryKeys.sessions(batchScope),
            }),
          ];
          for (const parentProjectId of affectedParents) {
            invalidations.push(
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.projectContexts(
                  batchScope,
                  parentProjectId,
                ),
              }),
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.worktreeGovernance(
                  batchScope,
                  parentProjectId,
                ),
              }),
            );
          }
          await Promise.allSettled(invalidations);
          useSidebarViewStore
            .getState()
            .releaseCommittingKeys(batchScope, batchKeys);
          if (failedReasons.length > 0) {
            setCommitFailure({
              key: `${batch.batchId}:failed`,
              message: `部分清理未完成（已自动恢复显示）：${failedReasons.join("；")}`,
            });
          } else if (warningMessages.length > 0) {
            setCommitFailure({
              key: `${batch.batchId}:warning`,
              message: `Worktree 已删除，部分关联服务未清理：${warningMessages.join("；")}`,
            });
          }
        }
      }
    },
  );

  // Immediately commit batches pushed into the flush queue (e.g., when a new cleanup batch starts).
  useEffect(() => {
    if (flushQueueCount === 0) return;
    const flushed = useSidebarViewStore.getState().takeFlushQueue(scope);
    for (const batch of flushed) {
      void commitBatch(batch);
    }
  }, [flushQueueCount, scope, commitBatch]);

  // Schedule auto-commit timer and smooth countdown bar for the active pending batch.
  useEffect(() => {
    if (!activeBatch) {
      setProgress(1);
      return;
    }
    const { batchId, durationMs, expiresAtMs, paused, remainingMs } =
      activeBatch;
    if (paused) {
      setProgress(Math.max(0, Math.min(1, remainingMs / durationMs)));
      return;
    }

    const delayMs = Math.max(0, expiresAtMs - Date.now());
    const timerId = window.setTimeout(() => {
      const taken = useSidebarViewStore
        .getState()
        .takePendingBatchForCommit(scope, batchId);
      if (taken) {
        void commitBatch(taken);
      }
    }, delayMs);

    let rafId = 0;
    const tick = () => {
      const left = Math.max(0, expiresAtMs - Date.now());
      setProgress(Math.max(0, Math.min(1, left / durationMs)));
      if (left > 0) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    tick();

    return () => {
      window.clearTimeout(timerId);
      window.cancelAnimationFrame(rafId);
    };
  }, [activeBatch, scope, commitBatch]);

  useEffect(() => {
    mountedScope.current = scope;
    return () => {
      const outgoing = runtimeRef.current;
      mountedScope.current = null;
      window.setTimeout(() => {
        if (mountedScope.current === scope) return;
        const store = useSidebarViewStore.getState();
        const pending = [
          ...store.takeFlushQueue(scope),
          ...store.takeAllPendingBatchesForCommit(scope),
        ];
        for (const batch of pending) {
          void commitBatch(batch, { runtime: outgoing });
        }
      }, 0);
    };
  }, [scope, commitBatch]);

  // Flush any still-pending batches on page unload so cleanups are never dropped silently.
  useEffect(() => {
    const handleBeforeUnload = () => {
      const store = useSidebarViewStore.getState();
      const pending = [
        ...store.takeFlushQueue(scope),
        ...store.takeAllPendingBatchesForCommit(scope),
      ];
      for (const batch of pending) {
        void commitBatch(batch, { keepalive: true });
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, [scope, commitBatch]);

  const handleUndo = useMemoizedFn(() => {
    if (!activeBatch) {
      return false;
    }
    useSidebarViewStore.getState().undoPendingBatch(scope, activeBatch.batchId);
    return true;
  });

  useGlobalShortcuts(
    {
      "workspace.undo-cleanup": () => {
        if (!activeBatch) {
          return false;
        }
        if (hasPresentModalOverlay() || hasKeyboardOverlay()) {
          return false;
        }
        const activeElement = document.activeElement;
        if (
          isEditableFocusTarget(activeElement) ||
          isTerminalFocusTarget(activeElement)
        ) {
          return false;
        }
        return handleUndo();
      },
    },
    Boolean(activeBatch),
  );

  const undoShortcutLabel = formatShortcutCombo("Mod+Z");

  return (
    <>
      {activeBatch && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={overlayRef}
              role="status"
              aria-live="polite"
              data-testid="cleanup-undo-toast"
              data-batch-id={activeBatch.batchId}
              data-paused={activeBatch.paused ? "true" : "false"}
              onMouseEnter={() => {
                useSidebarViewStore
                  .getState()
                  .pausePendingBatch(scope, activeBatch.batchId);
              }}
              onMouseLeave={() => {
                useSidebarViewStore
                  .getState()
                  .resumePendingBatch(scope, activeBatch.batchId);
              }}
              className="fixed bottom-5 left-1/2 z-[75] w-[min(440px,calc(100vw-2rem))] -translate-x-1/2 overflow-hidden rounded-xl border border-slate-700/90 bg-slate-900/95 text-slate-100 shadow-2xl backdrop-blur"
            >
              <div className="flex items-center justify-between gap-3 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <p
                    data-testid="cleanup-undo-toast-message"
                    className="truncate text-xs font-medium text-slate-100"
                  >
                    {formatBatchSummary(activeBatch)}
                  </p>
                  <p className="mt-0.5 text-[10px] text-slate-400">
                    {activeBatch.paused
                      ? "已暂停倒计时，移开鼠标继续"
                      : "6 秒后永久执行，可随时撤销"}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="cleanup-undo-button"
                  onClick={() => {
                    handleUndo();
                  }}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-slate-100 px-3 text-xs font-semibold text-slate-950 transition-colors hover:bg-white"
                >
                  <Undo2 className="h-3.5 w-3.5" />
                  <span>撤销</span>
                  <kbd className="rounded bg-slate-900/15 px-1 py-0.5 font-mono text-[10px] text-slate-800">
                    {undoShortcutLabel}
                  </kbd>
                </button>
              </div>
              <div className="h-1 w-full bg-slate-800">
                <div
                  data-testid="cleanup-undo-progress"
                  className="h-full origin-left bg-sky-400 transition-none"
                  style={{ transform: `scaleX(${progress})` }}
                />
              </div>
            </div>,
            document.body,
          )
        : null}
      {commitFailure ? (
        <StatusNotice
          kind="sidebar-cleanup-result"
          noticeKey={commitFailure.key}
          role="alert"
          onDismiss={() => setCommitFailure(null)}
          className="rounded-lg border border-amber-500/40 bg-slate-900/95 px-3.5 py-2.5 text-xs text-amber-200 shadow-xl"
        >
          {commitFailure.message}
        </StatusNotice>
      ) : null}
    </>
  );
}
