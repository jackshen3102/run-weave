import { useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { TerminalProjectContextListItem } from "@runweave/shared/terminal/project-context";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { removeRecentTerminalProjectContext } from "../../../features/terminal/input/recent-selection";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { useTerminalWorkspaceQueryClient } from "../../../features/terminal/queries/workspace";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import { HttpError } from "../../../services/http";
import {
  deleteTerminalWorktree,
  updateTerminalProjectContext,
} from "../../../services/terminal/index";
import { WorktreeCreateDialog } from "./worktree-create-dialog";
import { WorktreeDeleteDialog } from "./worktree-delete-dialog";
import { WorktreeGovernanceDialog } from "./worktree-governance-dialog";

export interface WorktreeCreateTarget {
  key: string;
  recycleSlotId?: string;
}

export function useWorktreeSingleActions(input: {
  parentProjectId: string | null;
  activeProjectId: string | null;
  sessions: readonly TerminalSessionListItem[];
  setCollapsed: (collapsed: boolean) => void;
}) {
  const { parentProjectId, activeProjectId, sessions, setCollapsed } = input;
  const { apiBase, onAuthExpired, scope, token } = useTerminalRuntime();
  const { queryClient } = useTerminalWorkspaceQueryClient();
  const removeProjectPreview = useTerminalPreviewStore(
    (state) => state.removeProjectPreview,
  );
  const selectProjectContext = useTerminalWorkspaceStore(
    (state) => state.selectProjectContext,
  );
  const setRequestError = useTerminalWorkspaceStore(
    (state) => state.setRequestError,
  );

  const [pendingProjectId, setPendingProjectId] = useState<string | null>(null);
  const [pendingDeletion, setPendingDeletion] =
    useState<TerminalProjectContextListItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);

  const togglePinned = useMemoizedFn(
    async (projectId: string, pinned: boolean): Promise<void> => {
      if (!parentProjectId || pendingProjectId) return;
      setPendingProjectId(projectId);
      try {
        await updateTerminalProjectContext(
          apiBase,
          token,
          parentProjectId,
          projectId,
          pinned,
        );
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: terminalQueryKeys.projectContexts(scope, parentProjectId),
          }),
          queryClient.invalidateQueries({
            queryKey: terminalQueryKeys.worktreeGovernance(
              scope,
              parentProjectId,
            ),
          }),
        ]);
        setRequestError(null);
      } catch (error) {
        setRequestError(String(error));
      } finally {
        setPendingProjectId(null);
      }
    },
  );

  const openSingleDeleteDialog = useMemoizedFn(
    (context: TerminalProjectContextListItem) => {
      setDeleteError(null);
      setPendingDeletion(context);
    },
  );

  const dismissSingleDeleteDialog = useMemoizedFn(() => {
    setDeleteError(null);
    setPendingDeletion(null);
  });

  const confirmSingleDeletion = useMemoizedFn(async (): Promise<void> => {
    const target = pendingDeletion;
    if (!target || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const result = await deleteTerminalWorktree(
        apiBase,
        token,
        target.parentProjectId,
        target.projectId,
      );
      removeProjectPreview(target.projectId);
      removeRecentTerminalProjectContext(
        scope,
        target.parentProjectId,
        target.projectId,
      );
      queryClient.removeQueries({
        queryKey: terminalQueryKeys.preview(scope, target.projectId),
      });
      if (activeProjectId === target.projectId) {
        const parentSession = sessions.find(
          (session) => session.projectId === target.parentProjectId,
        );
        selectProjectContext(
          target.parentProjectId,
          target.parentProjectId,
          parentSession?.terminalSessionId ?? null,
        );
      }
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: terminalQueryKeys.projectContexts(
            scope,
            target.parentProjectId,
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: terminalQueryKeys.worktreeGovernance(
            scope,
            target.parentProjectId,
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: terminalQueryKeys.sessions(scope),
        }),
      ]).catch((error: unknown) => {
        setRequestError(String(error));
      });
      setRequestError(null);
      setPendingDeletion(null);
      if (result.cleanupWarnings.length > 0) {
        setCleanupNotice(
          `Worktree 已删除，部分服务未清理：${result.cleanupWarnings
            .map(
              (warning) =>
                `${warning.devSessionId ?? "Dev Session"}（${warning.message}）`,
            )
            .join("；")}`,
        );
        setCollapsed(false);
      } else {
        setCleanupNotice(null);
      }
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        onAuthExpired?.();
        return;
      }
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  });

  return {
    pendingProjectId,
    pendingDeletion,
    deleting,
    deleteError,
    cleanupNotice,
    setCleanupNotice,
    togglePinned,
    openSingleDeleteDialog,
    dismissSingleDeleteDialog,
    confirmSingleDeletion,
  };
}

export function WorktreeRailDialogs({
  parentProjectId,
  activeProjectId,
  sessions,
  createTarget,
  governanceOpen,
  pendingDeletion,
  deleting,
  deleteError,
  setCollapsed,
  setCreateTarget,
  setGovernanceOpen,
  onDismissDelete,
  onConfirmDelete,
}: {
  parentProjectId: string | null;
  activeProjectId: string | null;
  sessions: readonly TerminalSessionListItem[];
  createTarget: WorktreeCreateTarget | null;
  governanceOpen: boolean;
  pendingDeletion: TerminalProjectContextListItem | null;
  deleting: boolean;
  deleteError: string | null;
  setCollapsed: (collapsed: boolean) => void;
  setCreateTarget: (target: WorktreeCreateTarget | null) => void;
  setGovernanceOpen: (open: boolean) => void;
  onDismissDelete: () => void;
  onConfirmDelete: () => Promise<void>;
}) {
  const { apiBase, scope, token } = useTerminalRuntime();
  const { queryClient } = useTerminalWorkspaceQueryClient();
  const removeProjectPreview = useTerminalPreviewStore(
    (state) => state.removeProjectPreview,
  );
  const selectProjectContext = useTerminalWorkspaceStore(
    (state) => state.selectProjectContext,
  );
  const setRequestError = useTerminalWorkspaceStore(
    (state) => state.setRequestError,
  );

  return (
    <>
      {parentProjectId &&
        createTarget &&
        createTarget.key === JSON.stringify([scope, parentProjectId]) && (
          <WorktreeCreateDialog
            key={`${createTarget.key}:${createTarget.recycleSlotId ?? ""}`}
            apiBase={apiBase}
            token={token}
            parent={parentProjectId}
            initialRecycleSlotId={createTarget.recycleSlotId}
            close={() => setCreateTarget(null)}
            created={(result) => {
              void Promise.all([
                queryClient.invalidateQueries({
                  queryKey: terminalQueryKeys.projectContexts(
                    scope,
                    parentProjectId,
                  ),
                }),
                queryClient.invalidateQueries({
                  queryKey: terminalQueryKeys.worktreeGovernance(
                    scope,
                    parentProjectId,
                  ),
                }),
                queryClient.invalidateQueries({
                  queryKey: terminalQueryKeys.sessions(scope),
                }),
              ])
                .then(() => {
                  selectProjectContext(
                    parentProjectId,
                    result.projectId,
                    result.terminalSessionId,
                  );
                  setCollapsed(false);
                  setRequestError(
                    result.setupStatus === "revision_mismatch_skipped"
                      ? "检出的初始化命令与批准版本不符，已跳过。"
                      : null,
                  );
                })
                .catch((error) => setRequestError(String(error)));
              setCreateTarget(null);
            }}
          />
        )}
      {parentProjectId && governanceOpen ? (
        <WorktreeGovernanceDialog
          apiBase={apiBase}
          token={token}
          parentProjectId={parentProjectId}
          onClose={() => setGovernanceOpen(false)}
          onRecycleItem={(childProjectId) => {
            setGovernanceOpen(false);
            setCreateTarget({
              key: JSON.stringify([scope, parentProjectId]),
              recycleSlotId: childProjectId,
            });
          }}
          onCompleted={(response) => {
            const deletedIds = new Set(
              response.results
                .filter((entry) => entry.status === "deleted")
                .map((entry) => entry.childProjectId),
            );
            for (const id of deletedIds) {
              removeProjectPreview(id);
              removeRecentTerminalProjectContext(scope, parentProjectId, id);
              queryClient.removeQueries({
                queryKey: terminalQueryKeys.preview(scope, id),
              });
            }
            if (activeProjectId && deletedIds.has(activeProjectId)) {
              const parentSession = sessions.find(
                (session) => session.projectId === parentProjectId,
              );
              selectProjectContext(
                parentProjectId,
                parentProjectId,
                parentSession?.terminalSessionId ?? null,
              );
            }
            void Promise.all([
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.projectContexts(
                  scope,
                  parentProjectId,
                ),
              }),
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.worktreeGovernance(
                  scope,
                  parentProjectId,
                ),
              }),
              queryClient.invalidateQueries({
                queryKey: terminalQueryKeys.sessions(scope),
              }),
            ]);
          }}
        />
      ) : null}
      <WorktreeDeleteDialog
        pendingDeletion={pendingDeletion}
        sessionCount={
          sessions.filter(
            (session) => session.projectId === pendingDeletion?.projectId,
          ).length
        }
        deleting={deleting}
        deleteError={deleteError}
        onDismiss={onDismissDelete}
        onConfirm={onConfirmDelete}
      />
    </>
  );
}
