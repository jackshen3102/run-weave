import { CodeReviewReportView } from "../../code-review/report";
import { TerminalConversationSidecar, useConversationTool } from "../../conversation/sidecar";
import { TerminalHandoffPanel } from "../../handoff/panel";
import { TerminalTaskSupervisionPanel } from "../../task-supervision/panel";
import { TerminalPreviewFileLink, type TerminalPreviewFileLinkIntent } from "./file-link";
import { useMemoizedFn } from "ahooks";
import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useGlobalShortcuts } from "../../../../features/keyboard/use-global-shortcuts";
import { useRegisterCommandCenterCapabilities } from "../../../../features/command-center/contributions";
import type { TerminalProjectListItem } from "@runweave/shared/terminal/project";
import type { TerminalSessionListItem } from "@runweave/shared/terminal/session";
import {
  getTerminalPreviewFileKind,
  isSupportedTerminalImagePreviewPath,
  isSupportedTerminalVideoPreviewPath,
} from "../../../../features/terminal/preview/file-types";
import { useTerminalRuntime } from "../../../../features/terminal/queries/provider";
import { Button } from "../../../ui/button";
import { useBranchUpdates } from "../../../../features/terminal/queries/branch-updates";
import { BranchUpdatesView } from "../branch-updates/view";
import { TerminalPreviewChangesView } from "../changes/view";
import { useTerminalPreviewPanelActions } from "./actions";
import { useTerminalPreviewPanelData } from "./use-data";
import {
  TerminalPreviewDeleteDialog,
  TerminalPreviewRenameDialog,
  TerminalPreviewResetDialog,
} from "./dialogs";
import { TerminalPreviewPanelShell } from "./shell";
import { TerminalPreviewQuickSearch } from "../search/quick-search";
import { useTerminalPreviewQuickSearch } from "../search/use-quick-search";
import { renderPreviewEmpty, TerminalPreviewFileView } from "../files/view";
import { TerminalRacePanel } from "../../race/race-panel";
import { useTerminalFileTree } from "../files/use-tree";
import { useTerminalMarkdownReferenceActions } from "../../markdown/use-actions";
import { useTerminalPreviewFileMutations } from "../files/use-mutations";
import { AgentObserverLauncher } from "../../automation/launcher";

interface TerminalPreviewPanelProps {
  fileLinkIntent?: TerminalPreviewFileLinkIntent | null;
  onFileLinkDone?: () => void;
  activeProject: TerminalProjectListItem | null;
  activeSession: TerminalSessionListItem | null;
  activePanelId: string | null;
  widthPx?: number;
  onEditProject: () => void;
}

function getPreviewParentDirectory(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/g, "");
  const lastSlashIndex = normalized.lastIndexOf("/");
  return lastSlashIndex > 0 ? normalized.slice(0, lastSlashIndex) : ".";
}

function shouldIgnoreQuickSearchShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest("input, textarea, select, [contenteditable='true'], .monaco-editor, .xterm"),
  );
}

export function TerminalPreviewPanel({
  fileLinkIntent,
  onFileLinkDone,
  activeProject,
  activeSession,
  activePanelId,
  widthPx,
  onEditProject,
}: TerminalPreviewPanelProps) {
  const { apiBase, onAuthExpired, token, scope, connectionName } = useTerminalRuntime();
  const selectTool = useConversationTool(activeSession?.terminalSessionId ?? null, activePanelId);
  const {
    closePreview, setWidth, expanded, activeTool, setActiveTool, setExpanded,
    setProjectPreviewMode, setOpenFileQuery, openFileInStore, selectChange,
    setChangesScopeInStore, setSelectedCommitOidInStore,
    setMarkdownViewModeInStore, setMarkdownSplitSourceWidthPct,
    setSvgViewModeInStore, setChangesViewModeInStore,
    mode, changesScope, query, selectedFilePath, selectedChangePath, selectedChangeKind,
    markdownViewMode, markdownSplitSourceWidthPct, svgViewMode, changesViewMode,
    searchItems, searchLoading, searchError, filePreview, setFilePreview,
    editorContent, setEditorContent, loadedMtimeMs, saveLoading, saveError, saveConflict, lastSavedAt,
    fileLoading, fileError, changes, changesLoading, changesError,
    branchChanges, branchChangesLoading, branchChangesError,
    branchCommits, branchCommitsLoading, branchCommitsError,
    activeBaseOid, activeCommitOid, fileDiff, diffLoading, diffError,
    assetRefreshKey, setAssetRefreshKey, markdownScrollRatio, setMarkdownScrollRatio,
    pathCopied, setPathCopied, pathCopiedTimeoutRef, projectId, hasProjectPath,
    absoluteInput, panelWidth, fileKind, isFileEditable, isDirty,
    confirmDiscardDraft: confirmEditorDiscard, handleRequestError,
    loadFile, loadDiff, loadChanges, saveFile, replaceLoadedFile,
    clearEditor, clearFilePreview, clearFileDiff, selectedPath, copyPath, refreshFileSearch,
  } = useTerminalPreviewPanelData({
    apiBase,
    token,
    activeProject,
    widthPx,
    onAuthExpired,
  });

  const reviewGuard = useRef<(() => boolean) | null>(null);
  const registerReviewGuard = useMemoizedFn((guard: (() => boolean) | null) => { reviewGuard.current = guard; });
  const confirmDiscardDraft = useMemoizedFn(() => confirmEditorDiscard() && (reviewGuard.current?.() ?? true));

  const branchUpdates = useBranchUpdates(
    projectId,
    activeProject?.path ?? null,
    activeTool === "preview" && mode === "branch-updates",
  );

  const quickSearch = useTerminalPreviewQuickSearch({
    apiBase,
    token,
    projectId,
    onRequestError: handleRequestError,
  });

  const {
    copyPath: copySelectedPath,
    openFilePath,
    refresh,
    setChangesViewMode,
    setMarkdownViewMode,
    setSvgViewMode,
    startMarkdownResize,
    startResize,
  } = useTerminalPreviewPanelActions({
    expanded,
    mode,
    projectId,
    query,
    selectedFilePath,
    copyPath,
    loadFile: async (filePath) => {
      if (isSupportedTerminalImagePreviewPath(filePath) || isSupportedTerminalVideoPreviewPath(filePath)) {
        setAssetRefreshKey((current) => current + 1);
        return;
      }
      await loadFile(filePath);
    },
    loadChanges,
    refreshTree: () => fileTree.refreshTree(),
    refreshSearchIndex: quickSearch.refreshIndex,
    setWidth,
    setOpenFileQuery,
    openFile: openFileInStore,
    setMarkdownViewModeInStore,
    setMarkdownSplitSourceWidthPct,
    setSvgViewModeInStore,
    setChangesViewModeInStore,
    clearFilePreview,
    setMarkdownScrollRatio,
    confirmDiscardDraft,
  });
  const markdownReference = useTerminalMarkdownReferenceActions({
    scope,
    activeSession,
    activePanelId,
    projectId,
    selectedFilePath,
    setMarkdownViewMode: setMarkdownViewModeInStore,
  });

  const fileTree = useTerminalFileTree({
    apiBase,
    token,
    projectId,
    hasProjectPath,
    onOpenFilePath: openFilePath,
  });
  const { loadRootDirectory, resetTree, invalidateDirectory } = fileTree;
  const projectPath = activeProject?.path ?? null;

  useEffect(() => {
    resetTree();
  }, [projectId, projectPath, resetTree]);

  useEffect(() => {
    if (mode === "explorer") void loadRootDirectory();
  }, [loadRootDirectory, mode, projectId, projectPath]);

  const invalidateFileTreeParents = useMemoizedFn((paths: string[]): void => {
    const directories = new Set(paths.map(getPreviewParentDirectory));
    for (const directoryPath of directories) invalidateDirectory(directoryPath);
  });

  const mutations = useTerminalPreviewFileMutations({
    cache: {
      clearDiff: clearFileDiff,
      clearFile: clearFilePreview,
      setFile: setFilePreview,
    },
    editor: {
      clear: clearEditor,
      confirmDiscard: confirmDiscardDraft,
      loadedMtimeMs,
      replaceFile: replaceLoadedFile,
    },
    filePreview,
    handleRequestError,
    projectId,
    refresh: {
      changes: loadChanges,
      fileSearch: refreshFileSearch,
      treeParents: invalidateFileTreeParents,
    },
  });

  const openPreviewFile = useMemoizedFn(
    (filePath: string, target?: { line?: number; column?: number }): void => {
      if (!projectId || !confirmDiscardDraft()) return;
      if (isDirty && filePreview) replaceLoadedFile(filePreview);
      quickSearch.closeSearch();
      setActiveTool("preview");
      const projectRelative = !filePath.startsWith("/") && hasProjectPath;
      openFileInStore(projectId, filePath, projectRelative ? "explorer" : "file");
      if (projectRelative) void fileTree.revealFile(filePath);
      clearFilePreview(filePath);
      setMarkdownScrollRatio(0);
      markdownReference.setTarget(
        filePath,
        target?.line ? { line: target.line, column: target.column ?? 1 } : undefined,
      );
    },
  );

  const revealQuickSearchDirectory = useMemoizedFn((directoryPath: string): void => {
    if (!projectId) return;
    quickSearch.closeSearch();
    setActiveTool("preview");
    setProjectPreviewMode(projectId, "explorer");
    void fileTree.revealDirectory(directoryPath);
  });

  const location = useLocation();
  const isWorkspaceRoute = /^\/terminal(?:\/|$)/u.test(location.pathname);
  const openQuickFileSearch = useMemoizedFn(() => {
    if (!projectId || !hasProjectPath) return;
    setActiveTool("preview");
    quickSearch.openSearch("files");
  });
  const previewCapabilities = useMemo(
    () => (isWorkspaceRoute ? { onOpenPreviewFileSearch: openQuickFileSearch } : null),
    [isWorkspaceRoute, openQuickFileSearch],
  );
  useRegisterCommandCenterCapabilities("workspace-preview", previewCapabilities);
  useGlobalShortcuts(
    {
      "preview.open-file": () => {
        if (quickSearch.open || activeTool !== "preview" || !projectId || !hasProjectPath) {
          return false;
        }
        quickSearch.openSearch("files");
        return true;
      },
    },
    isWorkspaceRoute,
  );

  const handleQuickSearchShortcut = useMemoizedFn((event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      event.altKey ||
      quickSearch.open ||
      activeTool !== "preview" ||
      !projectId ||
      !hasProjectPath ||
      !(event.metaKey || event.ctrlKey) ||
      shouldIgnoreQuickSearchShortcut(event.target)
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "f" && event.shiftKey) {
      event.preventDefault();
      quickSearch.openSearch("content");
    }
  });

  useEffect(() => {
    window.addEventListener("keydown", handleQuickSearchShortcut);
    return () => window.removeEventListener("keydown", handleQuickSearchShortcut);
  }, [handleQuickSearchShortcut]);

  const openFileMode = (): void => {
    if (projectId) setProjectPreviewMode(projectId, "file");
  };
  let previewBody: ReactNode;
  if (!activeProject) {
    previewBody = renderPreviewEmpty("No project selected");
  } else if (!hasProjectPath && !((mode === "file" || mode === "explorer") && selectedFilePath?.startsWith("/"))) {
    previewBody = renderPreviewEmpty(
      "Set a project path to use Preview",
      <Button type="button" size="sm" className="rounded-lg" onClick={onEditProject}>
        Set project path
      </Button>,
    );
  } else if (mode === "explorer" || mode === "file") {
    previewBody = (
      <TerminalPreviewFileView
        activeProject={activeProject}
        reviewContext={{
          scope,
          projectId: activeProject.projectId,
          terminalSessionId: activeSession?.terminalSessionId ?? null,
          panelId: markdownReference.targetPanelId,
          available: markdownReference.canInsertCode,
        }}
        onInsertReview={markdownReference.insertReview}
        registerReviewGuard={registerReviewGuard}
        fileTree={fileTree}
        navigation={{
          absoluteInput,
          mode,
          query,
          searchError,
          searchItems,
          searchLoading,
          selectedFilePath,
          onOpenFilePath: openFilePath,
          onOpenQuickSearch: () => quickSearch.openSearch("files"),
          onQueryChange: (nextQuery) => {
            if (projectId) setOpenFileQuery(projectId, nextQuery);
          },
          onRequestDeleteFile: mutations.requestDelete,
          onRequestRenameFile: mutations.requestRename,
        }}
        file={{
          active: activeTool === "preview",
          assetRefreshKey,
          data: filePreview,
          error: fileError,
          kind: fileKind,
          loading: fileLoading,
        }}
        editor={{
          content: editorContent,
          editable: isFileEditable,
          saveConflict,
          saveError,
          onContentChange: setEditorContent,
          onOverwrite: () => void saveFile({ overwrite: true }),
          onReload: () => {
            if (selectedFilePath && confirmDiscardDraft()) void loadFile(selectedFilePath);
          },
        }}
        display={{
          canInsertMarkdownReference: markdownReference.canInsert,
          canInsertCodeSelection: markdownReference.canInsertCode,
          lineTarget: markdownReference.lineTarget,
          markdownReferenceDisabledReason: markdownReference.disabledReason,
          markdownScrollRatio,
          markdownSplitSourceWidthPct,
          markdownViewMode,
          svgViewMode,
          onInsertMarkdownReference: markdownReference.insert,
          onInsertCodeSelection: markdownReference.insertCode,
          onMarkdownScrollRatioChange: setMarkdownScrollRatio,
          onRevealMarkdownSourceLine: markdownReference.revealSourceLine,
          onStartMarkdownResize: startMarkdownResize,
        }}
      />
    );
  } else if (mode === "branch-updates") {
    const readingKey = JSON.stringify([scope, projectId, activeProject.path]);
    previewBody = (
      <BranchUpdatesView
        key={readingKey}
        readingKey={readingKey}
        projectName={activeProject.name}
        connectionName={connectionName}
        data={branchUpdates.data}
        error={branchUpdates.error}
        loading={branchUpdates.isFetching}
        refresh={branchUpdates.refresh}
      />
    );
  } else if (mode === "changes") {
    previewBody = (
      <TerminalPreviewChangesView
        activeProject={activeProject}
        changes={{ data: changes, error: changesError, loading: changesLoading }}
        branchChanges={{
          data: branchChanges,
          error: branchChangesError,
          loading: branchChangesLoading,
        }}
        branchCommits={{
          data: branchCommits,
          error: branchCommitsError,
          loading: branchCommitsLoading,
        }}
        diff={{ data: fileDiff, error: diffError, loading: diffLoading }}
        markdownReference={{
          canInsert: markdownReference.canInsert,
          disabledReason: markdownReference.disabledReason,
          insert: markdownReference.insert,
          lineTarget: markdownReference.lineTarget,
          setTarget: markdownReference.setTarget,
        }}
        selection={{
          scope: changesScope,
          kind: selectedChangeKind,
          path: selectedChangePath,
          baseOid: activeBaseOid,
          commitOid: activeCommitOid,
          viewMode: changesViewMode,
        }}
        commands={{
          openFile: openFilePath,
          openFileMode,
          reloadDiff: (filePath, kind) =>
            void loadDiff(filePath, kind, {
              baseOid: kind === "branch" ? activeBaseOid : undefined,
              commitOid: kind === "commit" ? activeCommitOid : undefined,
            }),
          requestDelete: mutations.requestDelete,
          requestRename: mutations.requestRename,
          requestReset: mutations.requestReset,
          select: (filePath, kind) => {
            if (projectId) selectChange(projectId, filePath, kind);
          },
          selectScope: (nextScope) => {
            if (projectId) setChangesScopeInStore(projectId, nextScope);
          },
          selectCommit: (commitOid) => {
            if (projectId) setSelectedCommitOidInStore(projectId, commitOid);
          },
          setViewMode: setChangesViewMode,
        }}
      />
    );
  } else {
    previewBody = renderPreviewEmpty("Loading preview...");
  }
  const raceBody = <TerminalRacePanel />;
  const automationBody = <AgentObserverLauncher active={activeTool === "automation"} />;
  return (
    <>
      <TerminalPreviewPanelShell
        codeReviewBody={activeTool === "code-review" ? <CodeReviewReportView key={scope} /> : null}
        conversationBody={
          activeTool === "conversation" ? (
            <TerminalConversationSidecar
              projectId={activeProject?.projectId ?? ""}
              title={activeSession?.alias ?? "当前会话"}
              sessionId={activeSession?.terminalSessionId ?? null}
              panelId={activePanelId}
              currentThreadId={activeSession && !activeSession.panelSplitEnabled ? (activeSession.threadId ?? activeSession.lastThreadId ?? null) : null}
              onOpenFile={openPreviewFile}
            />
          ) : null
        }
        layout={{
          expanded,
          panelWidth,
          onClose: () => {
            if (confirmDiscardDraft()) closePreview();
          },
          onStartResize: startResize,
          onToggleExpanded: () => setExpanded(!expanded),
        }}
        tools={{ activeTool, onSetActiveTool: selectTool }}
        navigation={{
          activeProject,
          mode,
          onSetMode: (nextMode) => {
            if (projectId && confirmDiscardDraft()) setProjectPreviewMode(projectId, nextMode);
          },
        }}
        actions={{
          changesLoading,
          fileLoading: fileLoading || fileTree.loadingDirectories.size > 0,
          mode,
          onRefresh: refresh,
          copy: {
            copied: pathCopied,
            path: selectedPath,
            run: () => {
              void copySelectedPath().then((copied) => {
                if (!copied) return;
                setPathCopied(true);
                if (pathCopiedTimeoutRef.current !== null) {
                  window.clearTimeout(pathCopiedTimeoutRef.current);
                }
                pathCopiedTimeoutRef.current = window.setTimeout(() => {
                  setPathCopied(false);
                  pathCopiedTimeoutRef.current = null;
                }, 1500);
              });
            },
          },
          save: {
            available: isFileEditable,
            disabled: !isDirty || !isFileEditable || saveLoading,
            loading: saveLoading,
            run: () => void saveFile(),
            status: saveConflict
              ? "conflict"
              : saveLoading
                ? "saving"
                : isDirty
                  ? "unsaved"
                  : isFileEditable && lastSavedAt
                    ? "saved"
                    : isFileEditable
                      ? "editable"
                      : "readonly",
          },
        }}
        view={{
          changesViewMode,
          fileKind:
            mode === "changes" && selectedChangePath
              ? fileDiff?.path === selectedChangePath &&
                fileDiff.changeKind === selectedChangeKind &&
                fileDiff.contentKind &&
                (fileDiff.contentKind !== "text" || fileDiff.diffState === "unavailable")
                ? "unsupported"
                : getTerminalPreviewFileKind(selectedChangePath, null)
              : fileKind,
          markdownViewMode,
          mode,
          selectedChangePath,
          selectedPath,
          svgViewMode,
          onSetChanges: setChangesViewMode,
          onSetMarkdown: setMarkdownViewMode,
          onSetSvg: setSvgViewMode,
        }}
        activeTerminalSessionId={activeSession?.terminalSessionId ?? null}
        automationBody={automationBody}
        body={previewBody}
        raceBody={raceBody}
        handoffBody={<TerminalHandoffPanel sessionId={activeSession?.terminalSessionId ?? null} />}
        supervisionBody={
          activeTool === "task-supervision" ? (
            <TerminalTaskSupervisionPanel sessionId={activeSession?.terminalSessionId ?? null} />
          ) : null
        }
      />

      <TerminalPreviewQuickSearch
        open={quickSearch.open}
        mode={quickSearch.mode}
        query={quickSearch.query}
        results={quickSearch.results}
        loading={quickSearch.loading}
        error={quickSearch.error}
        truncated={quickSearch.truncated}
        onOpenChange={quickSearch.setOpen}
        onModeChange={quickSearch.setMode}
        onQueryChange={quickSearch.setQuery}
        onOpenFile={openPreviewFile}
        onRevealDirectory={revealQuickSearchDirectory}
      />

      {fileLinkIntent ? (
        <TerminalPreviewFileLink
          key={fileLinkIntent.id}
          intent={fileLinkIntent}
          onOpen={openPreviewFile}
          onDone={() => onFileLinkDone?.()}
          onError={handleRequestError}
        />
      ) : null}
      <TerminalPreviewRenameDialog
        error={mutations.error}
        path={mutations.renamePath}
        pending={mutations.pending === "rename"}
        target={mutations.renameTarget}
        onClearError={() => mutations.setError(null)}
        onClose={mutations.closeRename}
        onPathChange={mutations.setRenamePath}
        onSubmit={() => void mutations.submitRename()}
      />
      <TerminalPreviewDeleteDialog
        error={mutations.error}
        pending={mutations.pending === "delete"}
        target={mutations.deleteTarget}
        onClose={mutations.closeDelete}
        onSubmit={() => void mutations.submitDelete()}
      />
      <TerminalPreviewResetDialog
        error={mutations.error}
        pending={mutations.pending === "reset"}
        target={mutations.resetTarget}
        onClose={mutations.closeReset}
        onSubmit={() => void mutations.submitReset()}
      />
    </>
  );
}
