import { useRemoteTerminalScrollState, useVisibleTerminalOutput } from "./use-remote-scroll-state";
import { consumeComposerInsertion, usePromptInsertionRequest } from "./composer-insertion";
import { parseTerminalFileReference, type TerminalFileReference, type TerminalFileLinkContext } from "@runweave/shared/terminal/file-link";
import { useMemoizedFn } from "ahooks";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RuntimeStatusItem } from "@runweave/shared/runtime-status";
import type { Terminal } from "@xterm/xterm";
import type { TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import type { TerminalState } from "@runweave/shared/terminal/state";
import type { TerminalModeState } from "@runweave/shared/terminal/websocket";
import type { ClientMode } from "../../../features/client-mode";
import {
  logTerminalPerf,
  summarizeTerminalChunk,
} from "../../../features/terminal/output/performance";
import { normalizeTerminalBrowserUrl } from "../../../features/terminal/navigation/browser-url";
import { openTerminalBrowserUrl } from "../../../features/terminal/navigation/open-browser";
import { useLocalBrowserSource } from "../../../features/terminal/navigation/local-preview";
import { isSupportedFloatingComposerAgent } from "../../../features/terminal/input/floating-composer";
import { useTerminalPreviewStore } from "../../../features/terminal/preview/store";
import { useTerminalPromptInsertionStore } from "../../../features/terminal/input/prompt-store";
import { useTerminalConnection } from "../../../features/terminal/connection/use-connection";
import { MAX_TERMINAL_RECONNECT_ATTEMPTS } from "../../../features/terminal/connection/reconnect-policy";
import { useRuntimeStatusItem } from "../../../features/runtime-status/use-runtime-status";
import { useTerminalRuntime } from "../../../features/terminal/queries/provider";
import { scheduleTerminalViewportRefresh } from "../../../features/terminal/viewport/refresh";
import { useTerminalSearch } from "./use-search";
import { TerminalFloatingComposer } from "../input/floating-composer";
import { TerminalMobileControls } from "../input/mobile-controls";
import { TerminalSearchToolbar } from "../input/search-toolbar";
import { TerminalSurfaceLayout } from "./surface-layout";
import { useTerminalEmulator } from "./use-emulator";
import { useTerminalFloatingComposerController } from "../input/use-floating-composer-controller";
import { useTerminalScrollController } from "../input/use-terminal-scroll-controller";
import { useTerminalOutputStream } from "./use-output-stream";
import { useTerminalSnapshotRestore } from "./use-snapshot-restore";
import { useCompletionViewed } from "./use-completion-viewed";
import {
  IME_COMMIT_WINDOW_MS,
  recordTerminalPerfProbeEvent,
  TERMINAL_RESIZE_DEBOUNCE_MS,
  type TerminalImeCommit,
} from "./surface-utils";

interface TerminalSurfaceProps {
  active: boolean;
  obscured?: boolean;
  terminalSessionId: string;
  activeCommand?: string | null;
  clientMode?: ClientMode;
  layoutVersion?: string;
  paneWorkspace?: TerminalPanelWorkspace | null;
  activePanelId?: string | null;
  sessionStatus?: "running" | "exited";
  terminalState?: TerminalState;
  onResizePane?: (
    panelId: string,
    direction: "left" | "right" | "up" | "down",
    cells: number,
  ) => void;
  onViewportResize?: () => void;
  onOpenFileLink?: (
    reference: TerminalFileReference & { alternatePath?: string },
    panelId?: string,
  ) => void;
}

export function TerminalSurface({
  active,
  obscured = false,
  terminalSessionId,
  activeCommand = null,
  clientMode = "desktop",
  layoutVersion = "default",
  paneWorkspace = null,
  activePanelId = null,
  sessionStatus = "running",
  terminalState,
  onResizePane,
  onViewportResize,
  onOpenFileLink,
}: TerminalSurfaceProps) {
  const { apiBase, onAuthExpired, token, scope } = useTerminalRuntime();
  const localBrowserSource = useLocalBrowserSource(terminalSessionId);
  const terminalContainerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const createBrowserTab = useTerminalPreviewStore(
    (state) => state.createBrowserTab,
  );
  const openBrowser = useTerminalPreviewStore((state) => state.openBrowser);
  const activeBrowserProfileId = useTerminalPreviewStore(
    (state) => state.activeBrowserProfileId,
  );
  const promptInsertionRequest = usePromptInsertionRequest(active, terminalSessionId);
  const consumePromptInsertion = useTerminalPromptInsertionStore(
    (state) => state.consumeInsertion,
  );
  const refreshTerminalViewportRef = useRef<(() => void) | null>(null);
  const activeRef = useRef(active);
  const outputVisibleRef = useRef(active && !obscured);
  const onViewportResizeRef = useRef(onViewportResize);
  const onAuthExpiredRef = useRef(onAuthExpired);
  const openTerminalLinkRef = useRef<(uri: string) => void>(() => undefined);
  const openTerminalFileLink = useMemoizedFn((
    text: string,
    event: MouseEvent,
    context?: TerminalFileLinkContext,
    alternateText?: string,
  ) => {
    if (!active || !onOpenFileLink) return;
    const reference = parseTerminalFileReference(text);
    if (!reference) {
      setPasteError("This file link is not supported on the connected backend");
      return;
    }
    const alternatePath = alternateText ? parseTerminalFileReference(alternateText)?.path : undefined;
    let panelId: string | undefined;
    if (paneWorkspace && paneWorkspace.panels.length > 1) {
      const screen = terminalRef.current?.element?.querySelector(".xterm-screen");
      const bounds = screen?.getBoundingClientRect();
      const terminal = terminalRef.current;
      if (!bounds || !terminal) return;
      const x = Math.floor((event.clientX - bounds.left) * terminal.cols / bounds.width);
      const y = Math.floor((event.clientY - bounds.top) * terminal.rows / bounds.height);
      panelId = paneWorkspace.panels.find(({ geometry: g }) => g &&
        x >= g.paneLeft && x < g.paneLeft + g.paneWidth &&
        y >= g.paneTop && y < g.paneTop + g.paneHeight)?.panelId;
      if (!panelId) {
        setPasteError("Cannot determine the source terminal panel. Refresh the terminal and try again.");
        return;
      }
    }
    onOpenFileLink({ ...reference, context, ...(alternatePath ? { alternatePath } : {}) }, panelId);
  });
  const paneWorkspaceRef = useRef(paneWorkspace);
  paneWorkspaceRef.current = paneWorkspace;
  const openTerminalFileLinkRef = useRef(openTerminalFileLink);
  const apiBaseRef = useRef(apiBase);
  apiBaseRef.current = apiBase;
  const allowLocalFilePathsRef = useRef(!localBrowserSource);
  allowLocalFilePathsRef.current = !localBrowserSource;
  const tokenRef = useRef(token);
  const runtimeKindRef = useRef<"tmux" | "pty" | null>(null);
  const resetScrollInputRef = useRef<(() => void) | null>(null);
  const resetScrollInput = useMemoizedFn(() => resetScrollInputRef.current?.());
  const lastResizedAtRef = useRef<number | null>(null);
  const inputSequenceRef = useRef(0);
  const outputSequenceRef = useRef(0);
  const xtermUserInputSequenceRef = useRef(0);
  const lastInputSentAtRef = useRef<number | null>(null);
  const imeCommitRef = useRef<TerminalImeCommit | null>(null);
  const imeCompositionEndedAtRef = useRef<number | null>(null);
  const hasDeferredOutputRef = useRef(false);
  const deferredOutputRef = useRef("");
  const deferredSnapshotRef = useRef<{
    data: string;
    modes?: TerminalModeState;
  } | null>(null);
  const terminalFrameRef = useRef<HTMLElement | null>(null);
  const requiresSnapshotRestoreRef = useRef(false);
  const hasRenderedSnapshotRef = useRef(false);
  const restoreSnapshotRequestRef = useRef(0);
  const websocketContentVersionRef = useRef(0);
  const lastSentResizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const invalidateOutputRecoveryRef = useRef<() => void>(() => undefined);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [mobileKeybarOpen, setMobileKeybarOpen] = useState(false);
  const search = useTerminalSearch({ active: active && !obscured, clientMode, terminalRef });
  const scroll = useTerminalScrollController({
    resetScrollInput,
    refreshRemoteState: () => remoteScroll.refresh(),
    active,
    apiBase,
    runtimeKindRef,
    terminalRef,
    terminalSessionId,
    token,
  });
  const requestTmuxExitCopyMode = scroll.requestTmuxExitCopyMode;
  const tmuxScrollbackActive = scroll.tmuxScrollbackActive;

  const { enqueueResize, onOutput, onSnapshot, renderTerminalSnapshot, replayDeferredOutput } =
    useTerminalOutputStream({
      apiBase,
      onLocalReset: () => invalidateOutputRecoveryRef.current(),
      activeRef: outputVisibleRef,
      deferredOutputRef,
      deferredSnapshotRef,
      hasDeferredOutputRef,
      hasRenderedSnapshotRef,
      lastInputSentAtRef,
      outputSequenceRef,
      refreshTerminalViewportRef,
      requiresSnapshotRestoreRef,
      setHasNewOutputBelow: scroll.setHasNewOutputBelow,
      setTerminalAtBottom: scroll.setTerminalAtBottom,
      setTmuxScrollbackActive: scroll.setTmuxScrollbackActive,
      terminalRef,
      terminalFrameRef,
      terminalSessionId,
      websocketContentVersionRef,
    });

  useVisibleTerminalOutput(outputVisibleRef, active && !obscured, replayDeferredOutput, resetScrollInput);

  const {
    invalidateOutputRecovery,
    connectionStatus,
    error,
    notice,
    failureSince,
    lastCloseReason,
    reconnectAttempt,
    sendInput,
    sendResize,
    runtimeKind,
    singleRowScrollRef, normalizedScrollRef, sendScroll, requestScrollState,
    orderedResizeRef,
    terminalStatus: connectionTerminalStatus,
  } = useTerminalConnection({
    apiBase,
    terminalSessionId,
    token,
    onAuthExpired,
    onSnapshot,
    onOutput, onScrollState: (state) => remoteScroll.receive(state),
  });
  const remoteScroll = useRemoteTerminalScrollState(scroll, resetScrollInput, requestScrollState, connectionStatus, activePanelId);
  invalidateOutputRecoveryRef.current = invalidateOutputRecovery;
  useCompletionViewed({
    apiBase, token, terminalSessionId, panelId: paneWorkspace?.activePanelId,
    active: active && !obscured, atBottom: !scroll.remoteApplication && scroll.terminalAtBottom && !scroll.tmuxScrollbackActive && !scroll.hasNewOutputBelow,
    connected: connectionStatus === "connected", terminalRef,
  });
  const runtimeStatusItem = useMemo<RuntimeStatusItem>(() => {
    const observedAt = Date.now();
    const stopped =
      sessionStatus === "exited" || connectionTerminalStatus === "exited";
    const state = stopped
      ? "disabled"
      : connectionStatus === "connected"
        ? "healthy"
        : connectionStatus === "closed"
          ? "unhealthy"
          : "recovering";
    return {
      id: `frontend.terminal.websocket:${terminalSessionId}`,
      capabilityId: "terminal",
      label: `Terminal ${terminalSessionId.slice(0, 8)}`,
      state,
      summary: stopped
        ? "Terminal 已正常退出"
        : state === "healthy"
          ? "Terminal WebSocket 已连接"
          : state === "unhealthy"
            ? lastCloseReason ||
              (reconnectAttempt >= MAX_TERMINAL_RECONNECT_ATTEMPTS
                ? "Terminal WebSocket 重试已耗尽"
                : "Terminal WebSocket 已关闭")
            : "Terminal WebSocket 正在重连",
      observedAt,
      dependsOn: ["frontend.node.http", "frontend.node.auth"],
      recovery:
        state === "recovering" || state === "unhealthy"
          ? {
              startedAt: failureSince ?? observedAt,
              attempt: reconnectAttempt,
              maxAttempts: MAX_TERMINAL_RECONNECT_ATTEMPTS,
              nextAttemptAt: null,
              deadlineAt: null,
            }
          : null,
      facts: [],
      navigation: null,
    };
  }, [
    connectionStatus,
    failureSince,
    lastCloseReason,
    reconnectAttempt,
    connectionTerminalStatus,
    sessionStatus,
    terminalSessionId,
  ]);
  useRuntimeStatusItem(runtimeStatusItem, runtimeStatusItem.id);

  const sendTerminalInput = useMemoizedFn((data: string): void => {
    const now = performance.now();
    const imeCommit = imeCommitRef.current;
    if (
      imeCommit &&
      data === imeCommit.data &&
      now - imeCommit.at <= IME_COMMIT_WINDOW_MS
    ) {
      if (imeCommit.forwarded) {
        return;
      }
      imeCommit.forwarded = true;
    }

    inputSequenceRef.current += 1;
    lastInputSentAtRef.current = Date.now();
    logTerminalPerf("terminal.input.captured", {
      terminalSessionId,
      seq: inputSequenceRef.current,
      ...summarizeTerminalChunk(data),
    });
    recordTerminalPerfProbeEvent("terminal.input.captured", data, {
      terminalSessionId,
      seq: inputSequenceRef.current,
      ...summarizeTerminalChunk(data),
    });
    sendInput(data);
  });
  const floatingComposer = useTerminalFloatingComposerController({
    active: active && !obscured,
    activeCommand,
    apiBase,
    clientMode,
    error,
    paneWorkspace,
    searchOpen: search.open,
    scroll,
    sessionStatus,
    terminalRef,
    terminalSessionId,
    terminalState,
    token,
  });

  useLayoutEffect(() => {
    activeRef.current = active;
    const rows = terminalRef.current?.element?.querySelector<HTMLElement>(
      ".xterm-rows:not([data-terminal-frame-overlay])",
    );
    if (rows?.textContent) {
      terminalFrameRef.current = rows.cloneNode(true) as HTMLElement;
    }
  }, [active]);

  useEffect(() => {
    onViewportResizeRef.current = onViewportResize;
  }, [onViewportResize]);

  useEffect(() => {
    onAuthExpiredRef.current = onAuthExpired;
  }, [onAuthExpired]);

  useEffect(() => {
    openTerminalLinkRef.current = (uri: string): void => {
      if (window.electronAPI?.isElectron !== true) {
        void openTerminalBrowserUrl({
          url: uri,
          placement: { kind: "new-group" },
        }).catch(() => undefined);
        return;
      }
      const browserState = useTerminalPreviewStore.getState().browser;
      const activeBrowserTab = browserState.tabs.find(
        (tab) => tab.id === browserState.activeTabId,
      );
      if (
        activeBrowserTab &&
        window.electronAPI?.terminalBrowserCreateTab &&
        window.electronAPI.terminalBrowserGetWorkspace
      ) {
        // The renderer may still contain a placeholder group after startup.
        // Resolve the actual opener before requesting a tab in its group.
        void window.electronAPI
          .terminalBrowserGetWorkspace(activeBrowserProfileId)
          .then((workspace) => {
            const opener = workspace.tabs.find(
              (tab) => tab.tabId === workspace.activeTabId,
            );
            return openTerminalBrowserUrl({
              url: uri,
              source: localBrowserSource,
              profileId: activeBrowserProfileId,
              placement: opener
                ? {
                    kind: "current-group",
                    groupId: opener.browserGroupId,
                    openerTabId: opener.tabId,
                  }
                : { kind: "new-group" },
            });
          })
          .catch((error) => {
            useTerminalPreviewStore
              .getState()
              .updateBrowserTab(activeBrowserTab.id, {
                error:
                  error instanceof Error
                    ? error.message
                    : "Failed to open browser link",
              });
          })
          .finally(openBrowser);
        return;
      } else {
        const nextUrl = normalizeTerminalBrowserUrl(uri);
        if (!nextUrl.ok) return;
        createBrowserTab(nextUrl.url);
      }
      openBrowser();
    };
  }, [activeBrowserProfileId, createBrowserTab, openBrowser, localBrowserSource]);

  useEffect(() => { tokenRef.current = token; }, [token]);
  useEffect(() => { runtimeKindRef.current = runtimeKind; }, [runtimeKind]);

  useTerminalEmulator({
    enqueueResize, orderedResizeRef, activeRef, allowLocalFilePathsRef, apiBaseRef,
    clientMode, imeCommitRef, imeCompositionEndedAtRef, lastResizedAtRef, lastSentResizeRef,
    onBufferTypeChange: floatingComposer.setBufferType, onViewportResizeRef,
    onUserInputData: floatingComposer.handleUserInputData,
    onTextPaste: floatingComposer.textAttachments.capture,
    onRichPaste: floatingComposer.richPaste.capture,
    openTerminalLinkRef, openTerminalFileLinkRef, paneWorkspaceRef,
    refreshTerminalViewportRef, runtimeKindRef,
    singleRowScrollRef, normalizedScrollRef, sendScroll, scrollFeedbackRef: remoteScroll.feedbackRef,
    resetScrollInputRef, searchAddonRef: search.addonRef, sendResize, sendTerminalInput,
    setPasteError, setSearchResults: search.setResults, terminalContainerRef,
    terminalRef, terminalSessionId, tokenRef, xtermUserInputSequenceRef,
    onBottomStateChange: floatingComposer.handleBottomStateChange,
    onTmuxScrollbackActiveChange: floatingComposer.setTmuxScrollbackActive,
    onTmuxExitCopyModeRequest: floatingComposer.onTmuxExitCopyModeRequest,
  });

  const insertComposerDraft = floatingComposer.insertDraft;
  const composerInsertionEligible = floatingComposer.diagnostics.eligible &&
    floatingComposer.diagnostics.draftMirrorSupported;
  useEffect(() => {
    if (!active || !promptInsertionRequest) {
      return;
    }
    if (consumeComposerInsertion(promptInsertionRequest, paneWorkspace?.activePanelId ?? activePanelId,
      insertComposerDraft, consumePromptInsertion,
      composerInsertionEligible, scope)) return;
    if (!isSupportedFloatingComposerAgent({ activeCommand, terminalState })) {
      consumePromptInsertion(promptInsertionRequest.id);
      return;
    }
    const terminal = terminalRef.current;
    if (!terminal) {
      return;
    }
    const pasteReference = (): void => {
      terminal.paste(promptInsertionRequest.text);
      consumePromptInsertion(promptInsertionRequest.id);
    };
    if (runtimeKindRef.current === "tmux" && tmuxScrollbackActive) {
      requestTmuxExitCopyMode();
      const timeout = window.setTimeout(pasteReference, 320);
      return () => window.clearTimeout(timeout);
    }
    pasteReference();
  }, [
    active,
    activeCommand,
    activePanelId,
    consumePromptInsertion,
    composerInsertionEligible,
    scope,
    insertComposerDraft,
    paneWorkspace?.activePanelId,
    promptInsertionRequest,
    requestTmuxExitCopyMode,
    terminalState,
    tmuxScrollbackActive,
  ]);

  useEffect(() => {
    if (!active || !terminalRef.current) {
      return;
    }

    return scheduleTerminalViewportRefresh(
      () => {
        if (!activeRef.current || !terminalRef.current) {
          return;
        }

        terminalRef.current.focus();
        refreshTerminalViewportRef.current?.();
      },
      { delayMs: TERMINAL_RESIZE_DEBOUNCE_MS },
    );
  }, [active, layoutVersion]);

  useTerminalSnapshotRestore({
    active,
    apiBase,
    deferredSnapshotRef,
    hasDeferredOutputRef,
    hasRenderedSnapshotRef,
    onAuthExpiredRef,
    renderTerminalSnapshot,
    replayDeferredOutput,
    requiresSnapshotRestoreRef,
    restoreSnapshotRequestRef,
    terminalRef,
    terminalSessionId,
    tokenRef,
    websocketContentVersionRef,
  });

  useEffect(() => {
    if (active && clientMode === "mobile") {
      return;
    }

    setMobileKeybarOpen(false);
  }, [active, clientMode]);

  const showTerminalToolbar = active && clientMode !== "mobile";
  const showMobileKeybarToggle = active && clientMode === "mobile";
  const showPaneResizeHandle =
    active && clientMode !== "mobile" && Boolean(onResizePane);
  return (
    <TerminalSurfaceLayout
      active={active}
      error={error ?? pasteError}
      notice={notice}
      paneWorkspace={showPaneResizeHandle ? paneWorkspace : null}
      toolbar={
        showTerminalToolbar ? (
          <TerminalSearchToolbar
            inputRef={search.inputRef}
            open={search.open}
            query={search.query}
            results={search.results}
            options={search.options}
            onQueryChange={search.setQuery}
            onOptionsChange={search.setOptions}
            onRunSearch={search.run}
            onOpenChange={search.setOpen}
            onCloseFocus={() => terminalRef.current?.focus()}
          />
        ) : null
      }
      mobileControls={
        showMobileKeybarToggle ? (
          <TerminalMobileControls
            active={active}
            open={mobileKeybarOpen}
            terminalRef={terminalRef}
            onOpenChange={setMobileKeybarOpen}
            onSendInput={sendTerminalInput}
          />
        ) : null
      }
      controls={
        <TerminalFloatingComposer
          diagnostics={floatingComposer.diagnostics}
          textAttachments={floatingComposer.textAttachments}
          richPaste={floatingComposer.richPaste}
          draft={floatingComposer.draft}
          sending={floatingComposer.sending}
          sendError={floatingComposer.sendError}
          hasNewOutputBelow={floatingComposer.hasNewOutputBelow}
          instantReplyAvailable={floatingComposer.instantReplyAvailable}
          instantReplyFeedback={floatingComposer.instantReplyFeedback}
          instantReplyOpen={floatingComposer.instantReplyOpen}
          scrollButtonMode={floatingComposer.scrollButtonMode}
          showTrigger={floatingComposer.showTrigger}
          terminalRef={terminalRef}
          visible={floatingComposer.visible}
          onClose={floatingComposer.onClose}
          onDraftChange={floatingComposer.onDraftChange}
          onInstantReplyClose={floatingComposer.onInstantReplyClose}
          onInstantReplyOpen={floatingComposer.onInstantReplyOpen}
          onInstantReplySend={floatingComposer.onInstantReplySend}
          onOpen={floatingComposer.onOpen}
          onScrollToBottom={floatingComposer.onScrollToBottom}
          onSend={floatingComposer.onSend}
          onQueue={floatingComposer.onQueue}
          queueKey={floatingComposer.queueKey}
        />
      }
      terminalContainerRef={terminalContainerRef}
      terminalRef={terminalRef}
      onResizePane={onResizePane}
    />
  );
}
