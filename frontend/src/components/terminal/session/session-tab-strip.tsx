import { useMemoizedFn } from "ahooks";
import { useMemo } from "react";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import { Plus } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import {
  EMPTY_TERMINAL_TASKS,
  useTerminalSubtasksQuery,
} from "../../../features/terminal/queries/tasks";
import { useSubtaskUiStore } from "../../../features/terminal/state/subtask-ui-store";
import { useTerminalWorkspaceStore } from "../../../features/terminal/state/workspace-store";
import {
  buildReorderedProjectSessionIds,
  computeSubtaskTabGrouping,
} from "../../../features/terminal/subtasks/tab-grouping";
import { SortableTabs, type SortableTabRenderProps } from "../../ui/sortable-tabs";
import { TerminalSessionTab } from "./session-tab";

function getWorkspacePanelCount(
  workspace: { panels?: unknown[] } | null | undefined,
): number | null {
  return Array.isArray(workspace?.panels) ? workspace.panels.length : null;
}

interface TerminalSessionTabStripProps {
  visibleSessions: TerminalSessionListItem[];
  isMobileMonitor: boolean;
  loading: boolean;
  onReorderSessions: (orderedIds: string[]) => void;
  onSelectSession: (terminalSessionId: string) => void;
  onRequestCloseSession: (terminalSessionId: string) => void;
  onRequestEditAlias: (session: TerminalSessionListItem) => void;
  onPanelSplitEnabledChange: (
    terminalSessionId: string,
    enabled: boolean,
  ) => void;
  onToggleSessionDone: (terminalSessionId: string, done: boolean) => void;
  onRequestCreateSession: () => void;
  onMoveSession: (terminalSessionId: string, projectId: string) => Promise<void>;
}

export function TerminalSessionTabStrip({
  visibleSessions,
  isMobileMonitor,
  loading,
  onReorderSessions,
  onSelectSession,
  onRequestCloseSession,
  onRequestEditAlias,
  onPanelSplitEnabledChange,
  onToggleSessionDone,
  onRequestCreateSession,
  onMoveSession,
}: TerminalSessionTabStripProps) {
  const { scope } = useTerminalRuntime();
  const tasks =
    useTerminalSubtasksQuery(!isMobileMonitor).data ?? EMPTY_TERMINAL_TASKS;
  const {
    activeSessionId,
    panelWorkspaceBySessionId,
    terminalStateBySessionId,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeSessionId: state.activeSessionId,
      panelWorkspaceBySessionId: state.panelWorkspaceBySessionId,
      terminalStateBySessionId: state.terminalStateBySessionId,
    })),
  );
  const { expandedParentIds, dismissedReceiptKeys } = useSubtaskUiStore(
    useShallow((state) => ({
      expandedParentIds: state.expandedParentIds,
      dismissedReceiptKeys: state.dismissedReceiptKeys,
    })),
  );

  const grouping = useMemo(() => {
    if (isMobileMonitor) {
      return {
        displayedTabSessions: visibleSessions,
        childrenByParentId: {},
        childMetaBySessionId: {},
        deliverToSourceTaskBySessionId: {},
      };
    }
    return computeSubtaskTabGrouping({
      visibleSessions,
      tasks,
      activeSessionId,
      expandedParentIds,
      terminalStateBySessionId,
      dismissedReceiptKeys,
      scope,
    });
  }, [
    isMobileMonitor,
    visibleSessions,
    tasks,
    activeSessionId,
    expandedParentIds,
    terminalStateBySessionId,
    dismissedReceiptKeys,
    scope,
  ]);

  const handleReorder = useMemoizedFn((fromIndex: number, toIndex: number) => {
    const orderedIds = buildReorderedProjectSessionIds({
      projectSessions: visibleSessions,
      displayedTabSessions: grouping.displayedTabSessions,
      childrenByParentId: grouping.childrenByParentId,
      fromIndex,
      toIndex,
    });
    onReorderSessions(orderedIds);
  });

  return (
    <div className="flex h-[26px] items-stretch border-b border-slate-800">
      <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <SortableTabs
          items={grouping.displayedTabSessions}
          getItemId={(session) => session.terminalSessionId}
          onReorder={handleReorder}
          className="flex min-w-0 items-stretch"
          renderTab={(
            session: TerminalSessionListItem,
            sortProps: SortableTabRenderProps,
          ) => {
            return (
              <TerminalSessionTab
                session={session}
                isDragging={sortProps.isDragging}
                isMobileMonitor={isMobileMonitor}
                panelCount={
                  getWorkspacePanelCount(
                    panelWorkspaceBySessionId[session.terminalSessionId],
                  ) ??
                  session.panelCount ??
                  1
                }
                subtask={
                  isMobileMonitor
                    ? undefined
                    : {
                        badgeSummary:
                          grouping.childrenByParentId[session.terminalSessionId],
                        childMeta:
                          grouping.childMetaBySessionId[session.terminalSessionId],
                        isDeliverToSourceChild: Boolean(
                          grouping.deliverToSourceTaskBySessionId[
                            session.terminalSessionId
                          ],
                        ),
                      }
                }
                onSelectSession={onSelectSession}
                onRequestCloseSession={onRequestCloseSession}
                onRequestEditAlias={onRequestEditAlias}
                onMoveSession={onMoveSession}
                onPanelSplitEnabledChange={(enabled) => {
                  onPanelSplitEnabledChange(session.terminalSessionId, enabled);
                }}
                onToggleDone={(done) => {
                  onToggleSessionDone(session.terminalSessionId, done);
                }}
              />
            );
          }}
        />
        {!isMobileMonitor ? (
          <button
            type="button"
            disabled={loading}
            className="flex h-full w-10 shrink-0 items-center justify-center border-r border-slate-800 text-slate-300 hover:bg-slate-900/45 hover:text-slate-100 disabled:opacity-40"
            aria-label="New Terminal"
            title="New Terminal"
            onClick={onRequestCreateSession}
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
