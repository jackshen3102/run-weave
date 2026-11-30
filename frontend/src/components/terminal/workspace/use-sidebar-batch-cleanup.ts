import { useEffect, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { hasKeyboardOverlay } from "../../../features/keyboard/overlay-stack";
import {
  isEditableFocusTarget,
  isTerminalFocusTarget,
} from "../../../features/keyboard/use-global-shortcuts";
import { hasPresentModalOverlay } from "../../../features/overlay/registry";
import { removeRecentTerminalProjectContext } from "../../../features/terminal/input/recent-selection";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { terminalQueryKeys } from "../../../features/terminal/queries/keys";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { useTerminalWorkspaceQueryClient } from "../../../features/terminal/queries/workspace";
import { useSidebarViewStore } from "../../../features/terminal/state/sidebar-view-store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import type { SidebarCleanupCandidate } from "../../../features/terminal/status/cleanup-safety";
import { HttpError } from "../../../services/http";
import {
  batchCleanupWorktrees,
  deleteTerminalSession,
} from "../../../services/terminal/index";
import type { SidebarBatchRiskDialogConfirmPayload } from "./sidebar-batch-risk-dialog";

export function useSidebarBatchCleanup(input: {
  parentProjectId: string | null;
  activeProjectId: string | null;
  sessions: readonly TerminalSessionListItem[];
  multiSelectMode: boolean;
}) {
  const { parentProjectId, activeProjectId, sessions, multiSelectMode } = input;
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
  const clearSelection = useSidebarViewStore((state) => state.clearSelection);
  const enqueuePendingBatch = useSidebarViewStore(
    (state) => state.enqueuePendingBatch,
  );

  const [riskDialogCandidates, setRiskDialogCandidates] = useState<
    SidebarCleanupCandidate[] | null
  >(null);
  const [riskDialogSubmitting, setRiskDialogSubmitting] = useState(false);
  const [riskDialogError, setRiskDialogError] = useState<string | null>(null);

  useEffect(() => {
    setRiskDialogCandidates(null);
    setRiskDialogError(null);
  }, [scope, parentProjectId]);

  useEffect(() => {
    if (!multiSelectMode) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        riskDialogCandidates !== null ||
        hasPresentModalOverlay() ||
        hasKeyboardOverlay() ||
        isEditableFocusTarget(event.target) ||
        isTerminalFocusTarget(event.target)
      ) {
        return;
      }
      event.preventDefault();
      clearSelection();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [multiSelectMode, riskDialogCandidates, clearSelection]);

  const dispatchCleanupCandidates = useMemoizedFn(
    (candidates: SidebarCleanupCandidate[]) => {
      if (candidates.length === 0) return;
      if (candidates.every((candidate) => candidate.safe)) {
        enqueuePendingBatch(
          scope,
          candidates.map((candidate) => ({
            id: candidate.id,
            kind: candidate.kind,
            parentProjectId: candidate.parentProjectId,
            label: candidate.label,
          })),
        );
        return;
      }
      setRiskDialogError(null);
      setRiskDialogCandidates(candidates);
    },
  );

  const confirmRiskDialog = useMemoizedFn(
    async ({
      confirmedCandidates,
      forceConfirmedWorktreeIds,
    }: SidebarBatchRiskDialogConfirmPayload): Promise<void> => {
      if (riskDialogSubmitting || confirmedCandidates.length === 0) return;
      setRiskDialogSubmitting(true);
      setRiskDialogError(null);
      const forceSet = new Set(forceConfirmedWorktreeIds);
      const worktreesByParent = new Map<string, SidebarCleanupCandidate[]>();
      const terminalCandidates: SidebarCleanupCandidate[] = [];

      for (const candidate of confirmedCandidates) {
        if (candidate.kind === "worktree") {
          const list = worktreesByParent.get(candidate.parentProjectId);
          if (list) list.push(candidate);
          else worktreesByParent.set(candidate.parentProjectId, [candidate]);
        } else {
          terminalCandidates.push(candidate);
        }
      }

      const deletedWorktreeIds = new Set<string>();
      const failedMessages: string[] = [];
      const affectedParents = new Set<string>();

      try {
        for (const [groupParentId, groupItems] of worktreesByParent.entries()) {
          affectedParents.add(groupParentId);
          const response = await batchCleanupWorktrees(
            apiBase,
            token,
            groupParentId,
            {
              operationId: crypto.randomUUID(),
              childProjectIds: groupItems.map((item) => item.id),
              forceConfirmedProjectIds: groupItems
                .filter((item) => forceSet.has(item.id))
                .map((item) => item.id),
              deleteMergedLocalBranches: false,
              pruneMetadata: false,
            },
          );
          for (const result of response.results) {
            if (result.status === "deleted") {
              deletedWorktreeIds.add(result.childProjectId);
              removeProjectPreview(result.childProjectId);
              removeRecentTerminalProjectContext(
                scope,
                groupParentId,
                result.childProjectId,
              );
              queryClient.removeQueries({
                queryKey: terminalQueryKeys.preview(
                  scope,
                  result.childProjectId,
                ),
              });
            } else {
              const label =
                groupItems.find((item) => item.id === result.childProjectId)
                  ?.label ?? result.childProjectId;
              failedMessages.push(`${label}：${result.message ?? "删除失败"}`);
            }
          }
        }

        for (const candidate of terminalCandidates) {
          try {
            await deleteTerminalSession(apiBase, token, candidate.id);
          } catch (error) {
            if (error instanceof HttpError && error.status === 401) {
              onAuthExpired?.();
              return;
            }
            failedMessages.push(
              `${candidate.label}：${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        if (activeProjectId && deletedWorktreeIds.has(activeProjectId)) {
          const fallbackParentId =
            confirmedCandidates.find((item) => item.id === activeProjectId)
              ?.parentProjectId ?? parentProjectId;
          if (fallbackParentId) {
            const parentSession = sessions.find(
              (session) => session.projectId === fallbackParentId,
            );
            selectProjectContext(
              fallbackParentId,
              fallbackParentId,
              parentSession?.terminalSessionId ?? null,
            );
          }
        }

        const invalidations: Array<Promise<unknown>> = [
          queryClient.invalidateQueries({
            queryKey: terminalQueryKeys.sessions(scope),
          }),
        ];
        for (const affectedParentId of affectedParents) {
          invalidations.push(
            queryClient.invalidateQueries({
              queryKey: terminalQueryKeys.projectContexts(
                scope,
                affectedParentId,
              ),
            }),
            queryClient.invalidateQueries({
              queryKey: terminalQueryKeys.worktreeGovernance(
                scope,
                affectedParentId,
              ),
            }),
          );
        }
        await Promise.allSettled(invalidations);

        if (failedMessages.length > 0) {
          setRiskDialogError(failedMessages.join("；"));
        } else {
          setRiskDialogCandidates(null);
          clearSelection();
          setRequestError(null);
        }
      } catch (error) {
        if (error instanceof HttpError && error.status === 401) {
          onAuthExpired?.();
          return;
        }
        setRiskDialogError(
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        setRiskDialogSubmitting(false);
      }
    },
  );

  const dismissRiskDialog = useMemoizedFn(() => {
    setRiskDialogError(null);
    setRiskDialogCandidates(null);
  });

  return {
    riskDialogCandidates,
    riskDialogSubmitting,
    riskDialogError,
    dispatchCleanupCandidates,
    confirmRiskDialog,
    dismissRiskDialog,
  };
}
