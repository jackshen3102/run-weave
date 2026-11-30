import type { BookmarkMutation, BookmarkSnapshot } from "@runweave/shared/terminal-browser-bookmarks";
import type { TunnelSnapshot, TunnelConfigUpdate, TunnelImport, TunnelLogin, LocalRemoteDesktopInfo } from "@runweave/shared/tunnels";
import type { DesktopLocalBrowserSource } from "@runweave/shared/browser-local-tunnel";
import type { ConfigurationStatus } from "@runweave/shared/configuration";
import { contextBridge, ipcRenderer, shell, webUtils } from "electron";
import type {
  RunweaveElectronBridge,
  TerminalBrowserAnnotationUpdate,
  TerminalBrowserBounds,
  TerminalBrowserFindState,
} from "@runweave/shared/desktop-bridge";
import type { RemoteServiceRef, ResolvedServiceAccess } from "@runweave/shared/remote";
import type {
  TerminalBrowserCreateTabRequest,
  TerminalBrowserStateChangedEvent,
  TerminalBrowserWorkspaceSnapshot,
} from "@runweave/shared/terminal-browser-workspace";
import type {
  PackagedBackendConnectionState,
  RuntimeStatsSnapshot,
} from "@runweave/shared/runtime-monitor";
import type { SystemMonitorSnapshot } from "@runweave/shared/system-monitor";
import type {
  RuntimeStatusCapabilityId,
  RuntimeStatusReport,
} from "@runweave/shared/runtime-status";
import type {
  TerminalBrowserAnnotationState,
  TerminalBrowserAnnotationSubmission,
} from "@runweave/shared/terminal-browser-annotation";
import type { TerminalBrowserCdpProxyInfo } from "@runweave/shared/terminal-browser-cdp-proxy";
import type {
  TerminalBrowserAutomationFrame,
  TerminalBrowserAutomationFrameAcknowledgeRequest,
  TerminalBrowserAutomationSnapshot,
  TerminalBrowserAutomationViewStateRequest,
} from "@runweave/shared/terminal-browser-automation";
import type { TerminalBrowserDeviceState } from "@runweave/shared/terminal-browser-device";
import type { TerminalBrowserDisplayScaleState } from "@runweave/shared/terminal-browser-display-scale";
import type {
  TerminalBrowserMinimumViewportWidth,
  TerminalBrowserMinimumViewportWidthState,
} from "@runweave/shared/terminal-browser-minimum-width";
import type { TerminalBrowserHeaderState } from "@runweave/shared/terminal-browser-headers";
import type {
  ResolveTerminalBrowserProfileRequest,
  ResolvedTerminalBrowserProfile,
  TerminalBrowserProfileChangedEvent,
  TerminalBrowserProfileId,
  TerminalBrowserProfilePreferenceUpdate,
  TerminalBrowserProfilePreferences,
  TerminalBrowserProfileProxyMode,
  TerminalBrowserProfileRuntimeState,
} from "@runweave/shared/terminal-browser-profile";
import type {
  TerminalBrowserToolMenuAction,
  TerminalBrowserToolMenuRequest,
} from "@runweave/shared/terminal-browser-tool-menu";
import type {
  AttentionOpenDispatch,
  AttentionOpenResult,
  AttentionNotificationTarget,
  DesktopNotificationPreferences,
} from "@runweave/shared/attention";

const electronApi = {
  onScreenConversationOpen: (listener: (target: import("@runweave/shared/screen-recording").ScreenConversationLink) => void) => {
    let alive = true;
    const take = () => { void ipcRenderer.invoke("screen-conversation:take").then(value => { if (alive && value) listener(value); }).catch(() => {}); };
    ipcRenderer.on("screen-conversation:available", take); take();
    return () => { alive = false; ipcRenderer.off("screen-conversation:available", take); };
  },
  terminalBrowserGetPlugins: (profileId: TerminalBrowserProfileId) => ipcRenderer.invoke("terminal-browser:plugins-list", profileId),
  terminalBrowserRunPluginCommand: (request: import("@runweave/shared/browser-plugins").BrowserPluginCommand) => ipcRenderer.invoke("terminal-browser:plugin-command", request),
  platform: process.platform,
  downloadClipboardImage: (url: string) => ipcRenderer.invoke("clipboard:download-image", url),
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  showAttentionNotification: (target: AttentionNotificationTarget) =>
    ipcRenderer.invoke("attention:notify", target) as Promise<boolean>,
  onAttentionNotificationOpen: (listener: (target: AttentionNotificationTarget) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, target: AttentionNotificationTarget) => listener(target);
    ipcRenderer.on("attention:notification-open", wrapped);
    return () => ipcRenderer.off("attention:notification-open", wrapped);
  },
  setDesktopNotificationPreferences: (preferences: DesktopNotificationPreferences) =>
    ipcRenderer.invoke("notifications:set-preferences", preferences) as Promise<void>,
  showResourceNotification: (target: import("@runweave/shared/resource-monitor").ResourceNotificationTarget) => ipcRenderer.invoke("resource:notify", target),
  onResourceNotificationOpen: (listener: (target: import("@runweave/shared/resource-monitor").ResourceNotificationTarget) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, target: import("@runweave/shared/resource-monitor").ResourceNotificationTarget) => listener(target);
    ipcRenderer.on("resource:notification-open", wrapped);
    return () => ipcRenderer.off("resource:notification-open", wrapped);
  },
  showScheduledRunNotification: (target: { connectionId: string; runId: string; title: string; body: string }) =>
    ipcRenderer.invoke("scheduled-run:notify", target) as Promise<boolean>,
  onScheduledRunNotificationOpen: (listener: (target: { connectionId: string; runId: string }) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, target: { connectionId: string; runId: string }) => listener(target);
    ipcRenderer.on("scheduled-run:notification-open", wrapped);
    return () => ipcRenderer.off("scheduled-run:notification-open", wrapped);
  },
  listTunnels: () => ipcRenderer.invoke("tunnels:list") as Promise<TunnelSnapshot>,
  saveTunnels: (input: TunnelConfigUpdate) => ipcRenderer.invoke("tunnels:save-config", input) as Promise<TunnelSnapshot>,
  getLocalRemoteDesktopInfo: () => ipcRenderer.invoke("tunnels:local-remote-desktop") as Promise<LocalRemoteDesktopInfo>,
  connectTunnel: (id: string) => ipcRenderer.invoke("tunnels:connect", id) as Promise<void>,
  disconnectTunnel: (id: string) => ipcRenderer.invoke("tunnels:disconnect", id) as Promise<void>,
  retryTunnel: (id: string, forwardId?: string) => ipcRenderer.invoke("tunnels:retry", id, forwardId) as Promise<void>,
  loginTunnelBrowser: (input: TunnelLogin) => ipcRenderer.invoke("tunnels:login", input) as Promise<{persistent: boolean}>,
  selectTunnelBrowser: (id: string, terminalId: string) => ipcRenderer.invoke("tunnels:select-browser", id, terminalId) as Promise<void>,
  importTunnels: (input: TunnelImport) => ipcRenderer.invoke("tunnels:import", input) as Promise<TunnelSnapshot>,
  onTunnelsChanged: (listener: (snapshot: TunnelSnapshot) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: TunnelSnapshot) => listener(snapshot);
    ipcRenderer.on("tunnels:changed", wrapped); return () => ipcRenderer.off("tunnels:changed", wrapped);
  },
  onTunnelNotice: (listener: (message: string) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, message: string) => listener(message);
    ipcRenderer.on("tunnels:notice", wrapped); return () => ipcRenderer.off("tunnels:notice", wrapped);
  },
  onOpenTunnels: (listener: () => void) => {
    const wrapped = () => listener(); ipcRenderer.on("tunnels:open", wrapped); return () => ipcRenderer.off("tunnels:open", wrapped);
  },
  resolveTunnelService: (ref: RemoteServiceRef, token: string) => ipcRenderer.invoke("tunnels:resolve-service", ref, token) as Promise<ResolvedServiceAccess>,
  onAttentionOpenIntent: (
    listener: (intent: AttentionOpenDispatch) => void,
  ) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      intent: AttentionOpenDispatch,
    ) => listener(intent);
    ipcRenderer.on("attention:open-intent", wrapped);
    return () => ipcRenderer.off("attention:open-intent", wrapped);
  },
  onAttentionOpenCancelled: (listener: (requestId: string) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, requestId: string) =>
      listener(requestId);
    ipcRenderer.on("attention:open-cancel", wrapped);
    return () => ipcRenderer.off("attention:open-cancel", wrapped);
  },
  authorizeAttentionCompletion: (result: AttentionOpenResult) =>
    ipcRenderer.invoke(
      "attention:authorize-completion",
      result,
    ) as Promise<boolean>,
  reportAttentionOpenResult: (result: AttentionOpenResult) =>
    ipcRenderer.invoke("attention:open-result", result) as Promise<void>,
  setTerminalBadgeConnections: (connections) => ipcRenderer.invoke("terminal:badge-connections", connections),
  getTerminalBadgeStatus: () => ipcRenderer.invoke("terminal:badge-status"),
  getCompanionEnabled: () =>
    ipcRenderer.invoke("attention:get-companion-enabled") as Promise<boolean>,
  onCompanionEnabledChanged: (listener: (enabled: boolean) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, enabled: boolean) =>
      listener(enabled);
    ipcRenderer.on("attention:companion-enabled-changed", wrapped);
    return () =>
      ipcRenderer.off("attention:companion-enabled-changed", wrapped);
  },
  publishCompanionPresentation: (presentation) =>
    ipcRenderer.invoke(
      "attention:publish-companion-presentation",
      presentation,
    ) as Promise<void>,
  isElectron: true,
  managesPackagedBackend:
    (process.env.RUNWEAVE_MANAGES_PACKAGED_BACKEND ??
      process.env.BROWSER_VIEWER_MANAGES_PACKAGED_BACKEND) === "true",
  backendUrl:
    process.env.RUNWEAVE_BACKEND_URL ??
    process.env.BROWSER_VIEWER_BACKEND_URL ??
    "",
  getDevSessionAuth: (backendUrl: string) =>
    ipcRenderer.invoke("viewer:get-dev-session-auth", backendUrl),
  getPackagedBackendState: () =>
    ipcRenderer.invoke(
      "viewer:get-packaged-backend-state",
    ) as Promise<PackagedBackendConnectionState>,
  onPackagedBackendStateChange: (
    listener: (state: PackagedBackendConnectionState) => void,
  ) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      state: PackagedBackendConnectionState,
    ) => {
      listener(state);
    };

    ipcRenderer.on("viewer:packaged-backend-state", wrapped);
    return () => {
      ipcRenderer.off("viewer:packaged-backend-state", wrapped);
    };
  },
  restartPackagedBackend: () =>
    ipcRenderer.invoke(
      "viewer:restart-packaged-backend",
    ) as Promise<PackagedBackendConnectionState>,
  reloadRuntime: () =>
    ipcRenderer.invoke(
      "viewer:reload-runtime",
    ) as Promise<PackagedBackendConnectionState>,
  checkAppServer: () =>
    ipcRenderer.invoke("viewer:check-app-server") as Promise<boolean>,
  openExternal: (url: string) =>
    ipcRenderer.invoke("viewer:open-external", url),
  selectProjectDirectory: (defaultPath?: string) =>
    ipcRenderer.invoke(
      "viewer:select-project-directory",
      defaultPath,
    ) as Promise<string | null>,
  loadSuijiState: () => ipcRenderer.invoke("suiji:load"),
  saveSuijiProfile: (environment, profile) => ipcRenderer.invoke("suiji:save-profile", environment, profile),
  selectSuijiEnvironment: (environment) => ipcRenderer.invoke("suiji:select-environment", environment),
  getRuntimeStats: () =>
    ipcRenderer.invoke(
      "viewer:get-runtime-stats",
    ) as Promise<RuntimeStatsSnapshot>,
  getSystemMonitorSnapshot: () =>
    ipcRenderer.invoke("system-monitor:get") as Promise<SystemMonitorSnapshot>,
  getRuntimeStatusReport: () =>
    ipcRenderer.invoke(
      "runtime-status:get-report",
    ) as Promise<RuntimeStatusReport>,
  exportDesktopDiagnostics: () => ipcRenderer.invoke("runtime-status:export-diagnostics") as Promise<void>,
  getLocalConfigurationStatus: () => ipcRenderer.invoke("runtime-status:configuration") as Promise<ConfigurationStatus>,
  copyRuntimeStatusText: (value: string) =>
    ipcRenderer.invoke("runtime-status:copy-text", value) as Promise<boolean>,
  showRuntimeStatusNotification: (input: {
    capabilityId: RuntimeStatusCapabilityId;
    title: string;
    body: string;
  }) => ipcRenderer.invoke("runtime-status:notify", input) as Promise<boolean>,
  terminalBrowserGetBookmarks: () => ipcRenderer.invoke("terminal-browser:bookmarks-get"),
  terminalBrowserMutateBookmarks: (request: BookmarkMutation) => ipcRenderer.invoke("terminal-browser:bookmarks-mutate", request),
  terminalBrowserGetBookmarkTarget: (tabId: string) => ipcRenderer.invoke("terminal-browser:bookmark-target", tabId),
  onTerminalBrowserBookmarksChanged: (listener: (snapshot: BookmarkSnapshot) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, snapshot: BookmarkSnapshot) => listener(snapshot);
    ipcRenderer.on("terminal-browser:bookmarks-changed", wrapped);
    return () => { ipcRenderer.off("terminal-browser:bookmarks-changed", wrapped); };
  },
  terminalBrowserNavigate: (tabId: string, url: string, source?: DesktopLocalBrowserSource) =>
    ipcRenderer.invoke("terminal-browser:navigate", tabId, url, source),
  terminalBrowserInvalidateSource: (connectionId: string) => ipcRenderer.invoke("terminal-browser:invalidate-source", connectionId),
  terminalBrowserSyncSource: (source) => ipcRenderer.invoke("terminal-browser:sync-source", source),
  terminalBrowserGetWorkspace: (profileId: TerminalBrowserProfileId) =>
    ipcRenderer.invoke(
      "terminal-browser:get-workspace",
      profileId,
    ) as Promise<TerminalBrowserWorkspaceSnapshot>,
  terminalBrowserSleepIdleTabs: (profileId) =>
    ipcRenderer.invoke("terminal-browser:sleep-idle-tabs", profileId),
  terminalBrowserCreateTab: (request: TerminalBrowserCreateTabRequest) =>
    ipcRenderer.invoke("terminal-browser:create-tab", request) as Promise<void>,
  terminalBrowserRenameGroup: (
    profileId: TerminalBrowserProfileId,
    groupId: string,
    name: string,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:rename-group",
      profileId,
      groupId,
      name,
    ) as Promise<void>,
  terminalBrowserCloseGroup: (
    profileId: TerminalBrowserProfileId,
    groupId: string,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:close-group",
      profileId,
      groupId,
    ) as Promise<void>,
  terminalBrowserReorderGroupTabs: (
    profileId: TerminalBrowserProfileId,
    groupId: string,
    orderedTabIds: string[],
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:reorder-group-tabs",
      profileId,
      groupId,
      orderedTabIds,
    ) as Promise<void>,
  terminalBrowserReload: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:reload", tabId),
  terminalBrowserStop: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:stop", tabId),
  terminalBrowserGetFindState: (tabId) => ipcRenderer.invoke("terminal-browser:find-state", tabId),
  terminalBrowserFind: (tabId, command) => ipcRenderer.invoke("terminal-browser:find", tabId, command),
  onTerminalBrowserFindChanged: (listener) => {
    const wrapped = (_event: unknown, state: TerminalBrowserFindState) => listener(state);
    ipcRenderer.on("terminal-browser:find-changed", wrapped);
    return () => { ipcRenderer.off("terminal-browser:find-changed", wrapped); };
  },
  terminalBrowserGoBack: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:go-back", tabId),
  terminalBrowserGoForward: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:go-forward", tabId),
  terminalBrowserSetPresentation: (state) =>
    ipcRenderer.invoke("terminal-browser:set-presentation", state),
  terminalBrowserShow: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:show", tabId),
  terminalBrowserResolveAssistanceTarget: (target, revealPopup) =>
    ipcRenderer.invoke("terminal-browser:resolve-assistance-target", target, revealPopup),
  terminalBrowserHide: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:hide", tabId),
  terminalBrowserGetDeviceState: (tabId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:get-device-state",
      tabId,
    ) as Promise<TerminalBrowserDeviceState>,
  terminalBrowserSetDeviceState: (tabId: string, presetId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:set-device-state",
      tabId,
      presetId,
    ) as Promise<TerminalBrowserDeviceState>,
  terminalBrowserSetDisplayScale: (tabId: string, factor: number) =>
    ipcRenderer.invoke(
      "terminal-browser:set-display-scale",
      tabId,
      factor,
    ) as Promise<TerminalBrowserDisplayScaleState>,
  terminalBrowserSetMinimumViewportWidth: (
    tabId: string,
    width: TerminalBrowserMinimumViewportWidth,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:set-minimum-viewport-width",
      tabId,
      width,
    ) as Promise<TerminalBrowserMinimumViewportWidthState>,
  terminalBrowserSetBounds: (
    tabId: string,
    bounds: TerminalBrowserBounds | null,
  ) => ipcRenderer.invoke("terminal-browser:set-bounds", tabId, bounds),
  terminalBrowserOpenDevTools: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:open-devtools", tabId),
  terminalBrowserOpenToolMenu: (request: TerminalBrowserToolMenuRequest) =>
    ipcRenderer.invoke(
      "terminal-browser:open-tool-menu",
      request,
    ) as Promise<TerminalBrowserToolMenuAction | null>,
  terminalBrowserGetCdpProxyInfo: (tabId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:get-cdp-proxy-info",
      tabId,
    ) as Promise<TerminalBrowserCdpProxyInfo>,
  terminalBrowserGetHeaderRules: (profileId: TerminalBrowserProfileId) =>
    ipcRenderer.invoke(
      "terminal-browser:get-header-rules",
      profileId,
    ) as Promise<TerminalBrowserHeaderState>,
  terminalBrowserSetHeaderRules: (
    profileId: TerminalBrowserProfileId,
    rules: TerminalBrowserHeaderState["rules"],
    expectedRevision?: string,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:set-header-rules",
      profileId,
      rules,
      expectedRevision,
    ) as Promise<TerminalBrowserHeaderState>,
  onTerminalBrowserHeaderRulesChanged: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, data: { profileId: TerminalBrowserProfileId; state: TerminalBrowserHeaderState }) => listener(data);
    ipcRenderer.on("terminal-browser:header-rules-changed", wrapped);
    return () => { ipcRenderer.off("terminal-browser:header-rules-changed", wrapped); };
  },
  terminalBrowserRestoreProfilePreferences: () => ipcRenderer.invoke("terminal-browser:restore-profile-preferences") as Promise<TerminalBrowserProfilePreferences>,
  terminalBrowserGetProfilePreferences: () =>
    ipcRenderer.invoke(
      "terminal-browser:get-profile-preferences",
    ) as Promise<TerminalBrowserProfilePreferences>,
  terminalBrowserUpdateProfilePreferences: (
    update: TerminalBrowserProfilePreferenceUpdate,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:update-profile-preferences",
      update,
    ) as Promise<TerminalBrowserProfilePreferences>,
  terminalBrowserGetProfileRuntimes: () =>
    ipcRenderer.invoke("terminal-browser:get-profile-runtimes") as Promise<
      TerminalBrowserProfileRuntimeState[]
    >,
  terminalBrowserSetProfileProxyMode: (
    profileId: TerminalBrowserProfileId,
    proxyMode: TerminalBrowserProfileProxyMode,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:set-profile-proxy-mode",
      profileId,
      proxyMode,
    ) as Promise<TerminalBrowserProfileRuntimeState>,
  terminalBrowserResolveProfile: (
    request: ResolveTerminalBrowserProfileRequest,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:resolve-profile",
      request,
    ) as Promise<ResolvedTerminalBrowserProfile>,
  openAgentObserverTerminal: (source) => ipcRenderer.invoke("automation:open-terminal", source),
  onAgentObserverTerminal: (listener) => {
    const wrapped = (_event: Electron.IpcRendererEvent, source: { connectionId: string; terminalSessionId: string }) => listener(source);
    ipcRenderer.on("automation:open-terminal", wrapped);
    return () => { ipcRenderer.off("automation:open-terminal", wrapped); };
  },
  openAgentObserver: () => ipcRenderer.invoke("automation:open-window"),
  agentObserverWindows: (selected: string[]) => ipcRenderer.invoke("automation:windows", selected),
  agentObserverSimulators: (continuous: string[]) => ipcRenderer.invoke("automation:simulators", continuous),
  terminalBrowserAutomationGetSnapshot: () =>
    ipcRenderer.invoke(
      "terminal-browser:automation-get-snapshot",
    ) as Promise<TerminalBrowserAutomationSnapshot>,
  terminalBrowserAutomationSetViewState: (
    request: TerminalBrowserAutomationViewStateRequest,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:automation-set-view-state",
      request,
    ) as Promise<void>,
  terminalBrowserAutomationAcknowledgeFrame: (
    request: TerminalBrowserAutomationFrameAcknowledgeRequest,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:automation-ack-frame",
      request,
    ) as Promise<void>,
  onTerminalBrowserAutomationStateChanged: (
    listener: (snapshot: TerminalBrowserAutomationSnapshot) => void,
  ) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      snapshot: TerminalBrowserAutomationSnapshot,
    ) => listener(snapshot);
    ipcRenderer.on("terminal-browser:automation-state-changed", wrapped);
    return () =>
      ipcRenderer.off("terminal-browser:automation-state-changed", wrapped);
  },
  onTerminalBrowserAutomationFrame: (
    listener: (frame: TerminalBrowserAutomationFrame) => void,
  ) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      frame: TerminalBrowserAutomationFrame,
    ) => listener(frame);
    ipcRenderer.on("terminal-browser:automation-frame", wrapped);
    return () => ipcRenderer.off("terminal-browser:automation-frame", wrapped);
  },
  terminalBrowserOpenWhistleConsole: (profileId: TerminalBrowserProfileId) =>
    ipcRenderer.invoke(
      "terminal-browser:open-whistle-console",
      profileId,
    ) as Promise<void>,
  terminalBrowserCloseTab: (tabId: string) =>
    ipcRenderer.invoke("terminal-browser:close-tab", tabId),
  terminalBrowserAnnotationStart: (tabId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-start",
      tabId,
    ) as Promise<TerminalBrowserAnnotationState>,
  terminalBrowserAnnotationStop: (tabId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-stop",
      tabId,
    ) as Promise<TerminalBrowserAnnotationState>,
  terminalBrowserAnnotationList: (tabId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-list",
      tabId,
    ) as Promise<TerminalBrowserAnnotationState>,
  terminalBrowserAnnotationSetSelecting: (tabId: string, selecting: boolean) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-set-selecting",
      tabId,
      selecting,
    ) as Promise<TerminalBrowserAnnotationState>,
  terminalBrowserAnnotationSetSubmitting: (
    tabId: string,
    submitting: boolean,
  ) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-set-submitting",
      tabId,
      submitting,
    ) as Promise<TerminalBrowserAnnotationState>,
  terminalBrowserAnnotationDelete: (tabId: string, annotationId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-delete",
      tabId,
      annotationId,
    ) as Promise<TerminalBrowserAnnotationState>,
  terminalBrowserAnnotationFocus: (tabId: string, annotationId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-focus",
      tabId,
      annotationId,
    ) as Promise<TerminalBrowserAnnotationState>,
  terminalBrowserAnnotationSubmit: (tabId: string) =>
    ipcRenderer.invoke(
      "terminal-browser:annotation-submit",
      tabId,
    ) as Promise<TerminalBrowserAnnotationSubmission>,
  onTerminalBrowserStateChanged: (
    listener: (data: TerminalBrowserStateChangedEvent) => void,
  ) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      data: TerminalBrowserStateChangedEvent,
    ) => {
      listener(data);
    };
    ipcRenderer.on("terminal-browser:state-changed", wrapped);
    return () => {
      ipcRenderer.off("terminal-browser:state-changed", wrapped);
    };
  },
  onTerminalBrowserProfileChanged: (
    listener: (data: TerminalBrowserProfileChangedEvent) => void,
  ) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      data: TerminalBrowserProfileChangedEvent,
    ) => listener(data);
    ipcRenderer.on("terminal-browser:profile-changed", wrapped);
    return () => {
      ipcRenderer.off("terminal-browser:profile-changed", wrapped);
    };
  },
  onTerminalBrowserAnnotationUpdated: (
    listener: (data: TerminalBrowserAnnotationUpdate) => void,
  ) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      data: TerminalBrowserAnnotationUpdate,
    ) => {
      listener(data);
    };
    ipcRenderer.on("terminal-browser:annotation-updated", wrapped);
    return () => {
      ipcRenderer.off("terminal-browser:annotation-updated", wrapped);
    };
  },
  beep: () => shell.beep(),
} satisfies RunweaveElectronBridge;

contextBridge.exposeInMainWorld("electronAPI", electronApi);
