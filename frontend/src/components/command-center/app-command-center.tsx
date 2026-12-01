import { useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemoizedFn } from "ahooks";
import { useShallow } from "zustand/react/shallow";
import type { TerminalProjectContextListItem } from "@runweave/shared/terminal/project-context";
import type { ConnectionConfig } from "../../features/connection/types";
import { useGlobalShortcuts } from "../../features/keyboard/use-global-shortcuts";
import {
  buildCommandCenterActionItems,
  buildCommandCenterWorkspaceItems,
  useCommandCenterStore,
} from "../../features/command-center/contributions";
import { useCommandCenterFileSearch } from "../../features/command-center/use-file-search";
import type {
  CommandCenterActionItem,
  CommandCenterFileItem,
  CommandCenterWorkspaceItem,
} from "../../features/command-center/types";
import {
  useManagementExit,
  useSettingsCanLeave,
} from "../../features/settings/edit-session";
import { useSettingsNavigation } from "../../features/settings/navigation";
import { useSuijiDrawer } from "../../features/suiji/drawer-state";
import { useTerminalPreviewStore } from "../../features/terminal/preview/store";
import { terminalQueryKeys } from "../../features/terminal/queries/keys";
import {
  EMPTY_TERMINAL_PROJECTS,
  EMPTY_TERMINAL_SESSIONS,
} from "../../features/terminal/queries/workspace";
import { setTerminalNavigation } from "../../features/terminal/state/navigation";
import { useTerminalWorkspaceStore } from "../../features/terminal/state/workspace-store";
import { useConnectionAttentionSlots } from "../../features/terminal/status/use-attention-slots";
import {
  listTerminalProjects,
  listTerminalSessions,
} from "../../services/terminal/index";
import { StatusNotice } from "../status-notice";
import { CommandCenterDialog } from "./command-center-dialog";

export interface AppCommandCenterProps {
  apiBase: string;
  token: string | null;
  scope: string;
  enabled: boolean;
  connections: ConnectionConfig[];
  activeConnectionId: string | null;
  onSelectConnection?: (connectionId: string) => void;
}

export function AppCommandCenter({
  apiBase,
  token,
  scope,
  enabled,
  connections,
  activeConnectionId,
  onSelectConnection,
}: AppCommandCenterProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const openSettings = useSettingsNavigation();
  const managementExit = useManagementExit();
  const canLeaveManagement = useSettingsCanLeave();

  const { open, activeTab, capabilities, toggleCommandCenter, setActiveTab } =
    useCommandCenterStore(
      useShallow((state) => ({
        open: state.open,
        activeTab: state.activeTab,
        capabilities: state.capabilities,
        toggleCommandCenter: state.toggleCommandCenter,
        setActiveTab: state.setActiveTab,
      })),
    );

  const [query, setQuery] = useState("");
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const isWorkspaceView = /^\/terminal(?:\/|$)/u.test(location.pathname);

  const setOpen = useMemoizedFn((nextOpen: boolean) => {
    const store = useCommandCenterStore.getState();
    if (nextOpen) {
      store.openCommandCenter();
    } else {
      store.closeCommandCenter();
      setQuery("");
    }
  });

  useGlobalShortcuts(
    {
      "command-center.toggle": () => {
        if (!enabled) return false;
        if (useCommandCenterStore.getState().open) {
          setOpen(false);
        } else {
          toggleCommandCenter();
        }
        return true;
      },
    },
    enabled,
  );

  const queryReady = enabled && open && Boolean(apiBase && token);
  const projectsQuery = useQuery({
    queryKey: terminalQueryKeys.projects(scope),
    queryFn: () => listTerminalProjects(apiBase, token ?? ""),
    enabled: queryReady,
  });
  const sessionsQuery = useQuery({
    queryKey: terminalQueryKeys.sessions(scope),
    queryFn: () => listTerminalSessions(apiBase, token ?? ""),
    enabled: queryReady,
  });

  const projects = projectsQuery.data ?? EMPTY_TERMINAL_PROJECTS;
  const sessions = sessionsQuery.data ?? EMPTY_TERMINAL_SESSIONS;

  const attentionSlotsBySessionId =
    useConnectionAttentionSlots(activeConnectionId);

  const {
    activeParentProjectId,
    activeProjectId,
    activeSessionId,
    panelWorkspaceBySessionId,
    completionMarkers,
    terminalStateBySessionId,
    projectNavigationHistory,
  } = useTerminalWorkspaceStore(
    useShallow((state) => ({
      activeParentProjectId: state.activeParentProjectId,
      activeProjectId: state.activeProjectId,
      activeSessionId: state.activeSessionId,
      panelWorkspaceBySessionId: state.panelWorkspaceBySessionId,
      completionMarkers: state.completionMarkers,
      terminalStateBySessionId: state.terminalStateBySessionId,
      projectNavigationHistory: state.projectNavigationHistory,
    })),
  );

  const contextsByParentProjectId = useMemo(() => {
    const record: Record<string, readonly TerminalProjectContextListItem[]> = {};
    if (!open) return record;
    for (const project of projects) {
      const cached = queryClient.getQueryData<TerminalProjectContextListItem[]>(
        terminalQueryKeys.projectContexts(scope, project.projectId),
      );
      if (cached?.length) {
        record[project.projectId] = cached;
      }
    }
    return record;
  }, [open, projects, queryClient, scope]);

  const effectiveCapabilities = useMemo(
    () => (capabilities.scope === scope ? capabilities : {}),
    [capabilities, scope],
  );
  const workspaceProjectId =
    effectiveCapabilities.activeProjectId ?? activeProjectId;
  const workspaceProjectPath = effectiveCapabilities.activeProjectPath ?? null;
  const hasWorkspaceFiles = Boolean(
    isWorkspaceView && workspaceProjectId && workspaceProjectPath,
  );

  const fileSearch = useCommandCenterFileSearch({
    open,
    enabled: hasWorkspaceFiles,
    activeTab,
    apiBase,
    token: token ?? "",
    scope,
    projectId: workspaceProjectId,
    query,
  });

  const workspaceItems = useMemo(() => {
    if (!open) return [];
    return buildCommandCenterWorkspaceItems({
      scope,
      query,
      projects,
      sessions,
      contextsByParentProjectId,
      activeParentProjectId,
      activeProjectId,
      activeSessionId,
      panelWorkspaceBySessionId,
      attentionSlotsBySessionId,
      completionMarkers,
      terminalStateBySessionId,
      projectNavigationHistory,
    });
  }, [
    activeParentProjectId,
    activeProjectId,
    activeSessionId,
    attentionSlotsBySessionId,
    completionMarkers,
    contextsByParentProjectId,
    open,
    panelWorkspaceBySessionId,
    projectNavigationHistory,
    projects,
    query,
    scope,
    sessions,
    terminalStateBySessionId,
  ]);

  const navigateLeavingManagement = useMemoizedFn(
    (action: () => void, label: string) => {
      if (managementExit?.active && canLeaveManagement) {
        managementExit.exit(action);
      } else if (managementExit?.active) {
        managementExit.prepare(action, label);
      } else {
        action();
      }
    },
  );

  const handleCopyText = useMemoizedFn((label: string, text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopyNotice(`已复制${label}：${text}`);
      })
      .catch(() => {
        setCopyNotice(`复制${label}失败`);
      });
  });

  const actionItems = useMemo(() => {
    if (!open) return [];
    return buildCommandCenterActionItems({
      query,
      isWorkspaceView,
      capabilities: effectiveCapabilities,
      connections,
      activeConnectionId,
      onSelectConnection,
      onReturnToWorkspace: () => {
        navigateLeavingManagement(() => navigate("/terminal"), "返回终端工作区");
      },
      onOpenSettings: (page) => openSettings(page ?? "appearance"),
      onOpenSuiji: () => useSuijiDrawer.getState().setOpen(true),
      onOpenDailyOverview: () => navigate("/daily-overview"),
      onOpenScheduledTasks: () => navigate("/scheduled-tasks"),
      onCopyText: handleCopyText,
    });
  }, [
    activeConnectionId,
    connections,
    effectiveCapabilities,
    handleCopyText,
    isWorkspaceView,
    navigate,
    navigateLeavingManagement,
    onSelectConnection,
    open,
    openSettings,
    query,
  ]);

  const handleSelectWorkspace = useMemoizedFn(
    (item: CommandCenterWorkspaceItem) => {
      if (isWorkspaceView && effectiveCapabilities.onSelectWorkspaceTarget) {
        effectiveCapabilities.onSelectWorkspaceTarget({
          parentProjectId: item.parentProjectId,
          projectId: item.projectId,
          terminalSessionId: item.terminalSessionId,
        });
        return;
      }
      const enter = () => {
        setTerminalNavigation(scope, {
          parentProjectId: item.parentProjectId,
          projectId: item.projectId,
          terminalSessionId: item.terminalSessionId,
        });
        useTerminalWorkspaceStore
          .getState()
          .selectProjectContext(
            item.parentProjectId,
            item.projectId,
            item.terminalSessionId,
          );
        navigate(
          item.terminalSessionId
            ? `/terminal/${encodeURIComponent(item.terminalSessionId)}`
            : "/terminal",
        );
      };
      navigateLeavingManagement(enter, `切换到 ${item.title}`);
    },
  );

  const handleSelectFile = useMemoizedFn((item: CommandCenterFileItem) => {
    if (effectiveCapabilities.onOpenFile) {
      effectiveCapabilities.onOpenFile(item.path);
      return;
    }
    useTerminalPreviewStore.getState().openFile(item.projectId, item.path, "file");
  });

  const handleSelectAction = useMemoizedFn((item: CommandCenterActionItem) => {
    void item.run();
  });

  return (
    <>
      {copyNotice ? (
        <StatusNotice
          kind="command-center-copy"
          noticeKey={copyNotice}
          duration={2500}
          onDismiss={() => setCopyNotice(null)}
          className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100 shadow-lg"
        >
          {copyNotice}
        </StatusNotice>
      ) : null}
      {enabled ? (
        <CommandCenterDialog
          open={open}
          onOpenChange={setOpen}
          view={{
            activeTab,
            onTabChange: setActiveTab,
            query,
            onQueryChange: setQuery,
            hasWorkspaceFiles,
          }}
          data={{
            workspaceItems,
            actionItems,
            fileItems: fileSearch.items,
            filesLoading: fileSearch.loading,
            filesError: fileSearch.error,
          }}
          handlers={{
            onSelectWorkspace: handleSelectWorkspace,
            onSelectFile: handleSelectFile,
            onSelectAction: handleSelectAction,
          }}
        />
      ) : null}
    </>
  );
}
