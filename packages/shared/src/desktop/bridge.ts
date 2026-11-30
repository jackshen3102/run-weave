import type { BookmarkMutation, BookmarkResult, BookmarkSnapshot, BookmarkTargetResult } from "../browser/bookmarks";
import type { BrowserPluginCommand, BrowserPluginSnapshot } from "../browser/plugins";
import type { TerminalBadgeConnection, TerminalBadgeStatus } from "../terminal/unread";
import type { TunnelSnapshot, TunnelConfigUpdate, TunnelImport, TunnelLogin, LocalRemoteDesktopInfo } from "../tunnels/index";
import type { LoginResponse } from "../protocol";
import type { DesktopLocalBrowserSource } from "../browser/local-tunnel";
import type { ConfigurationStatus } from "../configuration";
import type { SuijiDesktopState, SuijiEnvironment, SuijiProfile } from "../suiji/desktop";
import type { RemoteServiceRef, ResolvedServiceAccess } from "../remote/index";
import type { BrowserAssistanceTarget } from "../browser/assistance";
import type {
  AttentionOpenDispatch,
  AttentionOpenIntent,
  AttentionOpenResult,
  AttentionNotificationTarget,
  CompanionPresentationState,
  CompanionWindowDragRequest,
  DesktopNotificationPreferences,
} from "../attention";
import type {
  PackagedBackendConnectionState,
  RuntimeStatsSnapshot,
} from "../monitoring/runtime";
import type { SystemMonitorSnapshot } from "../monitoring/system";
import type {
  RuntimeStatusCapabilityId,
  RuntimeStatusReport,
} from "../monitoring/runtime-status";
import type {
  TerminalBrowserAnnotationState,
  TerminalBrowserAnnotationSubmission,
} from "../browser/annotation";
import type { TerminalBrowserCdpProxyInfo } from "../browser/cdp-proxy";
import type { TerminalBrowserFindCommand, TerminalBrowserFindState } from "../browser/find";
export type { TerminalBrowserFindCommand, TerminalBrowserFindState } from "../browser/find";
import type {
  AgentObserverWindowFrame,
  AgentObserverSimulatorFrame,
  TerminalBrowserAutomationFrame,
  TerminalBrowserAutomationFrameAcknowledgeRequest,
  TerminalBrowserAutomationSnapshot,
  TerminalBrowserAutomationViewStateRequest,
} from "../browser/automation";
import type {
  TerminalBrowserDevicePresetId,
  TerminalBrowserDeviceState,
} from "../browser/device";
import type { TerminalBrowserDisplayScaleState } from "../browser/display-scale";
import type { TerminalBrowserHeaderState } from "../browser/headers";
import type {
  TerminalBrowserMinimumViewportWidth,
  TerminalBrowserMinimumViewportWidthState,
} from "../browser/minimum-width";
import type {
  ResolveTerminalBrowserProfileRequest,
  ResolvedTerminalBrowserProfile,
  TerminalBrowserProfileChangedEvent,
  TerminalBrowserProfileId,
  TerminalBrowserProfilePreferenceUpdate,
  TerminalBrowserProfilePreferences,
  TerminalBrowserProfileProxyMode,
  TerminalBrowserProfileRuntimeState,
} from "../browser/profile";
import type {
  TerminalBrowserToolMenuAction,
  TerminalBrowserToolMenuRequest,
} from "../browser/tool-menu";
import type {
  TerminalBrowserSleepResult,
  TerminalBrowserCreateTabRequest,
  TerminalBrowserStateChangedEvent,
  TerminalBrowserSnapshot,
  TerminalBrowserWorkspaceSnapshot,
} from "../browser/workspace";
export type {
  TerminalBrowserSnapshot,
  TerminalBrowserTabSnapshot,
  TerminalBrowserUpdate,
} from "../browser/workspace";

/** Per-renderer-document revision; host identity comes from the IPC sender. */
export interface TerminalBrowserPresentationState {
  revision: number;
  active: boolean;
  suppressed: boolean;
}

export interface TerminalBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  emulationScale?: number;
  horizontalOffsetX?: number;
}

export interface TerminalBrowserAnnotationUpdate {
  tabId: string;
  state: TerminalBrowserAnnotationState;
}

export interface RunweaveCompanionBridge {
  reportContentSize: (size: { width: number; height: number }) => Promise<void>;
  setMousePassthrough: (passthrough: boolean) => Promise<void>;
  dragWindow: (request: CompanionWindowDragRequest) => void;
  openSlot: (intent: AttentionOpenIntent) => Promise<AttentionOpenResult>;
}

export interface ClipboardImageDownload {
  mimeType: string;
  dataBase64: string;
}

export interface RunweaveElectronBridge {
  downloadClipboardImage: (url: string) => Promise<ClipboardImageDownload>;
  exportDesktopDiagnostics?: () => Promise<void>;
  getLocalConfigurationStatus: () => Promise<ConfigurationStatus>;
  platform: string;
  onScreenConversationOpen: (listener: (target: import("../screen-recording/conversation-link").ScreenConversationLink) => void) => () => void;
  isElectron: boolean;
  /** Resolve only a user-provided, disk-backed File; synthetic files return an empty path. */
  getPathForFile: (file: File) => string;
  showAttentionNotification: (target: AttentionNotificationTarget) => Promise<boolean>;
  onAttentionNotificationOpen: (listener: (target: AttentionNotificationTarget) => void) => () => void;
  setDesktopNotificationPreferences: (preferences: DesktopNotificationPreferences) => Promise<void>;
  showResourceNotification: (target: import("../monitoring/resource-monitor").ResourceNotificationTarget) => Promise<"submitted" | "skipped" | "unavailable" | "failed">;
  onResourceNotificationOpen: (listener: (target: import("../monitoring/resource-monitor").ResourceNotificationTarget) => void) => () => void;
  showScheduledRunNotification: (target: { connectionId: string; runId: string; title: string; body: string }) => Promise<boolean>;
  onScheduledRunNotificationOpen: (listener: (target: { connectionId: string; runId: string }) => void) => () => void;
  listTunnels: () => Promise<TunnelSnapshot>;
  getLocalRemoteDesktopInfo: () => Promise<LocalRemoteDesktopInfo>;
  saveTunnels: (input: TunnelConfigUpdate) => Promise<TunnelSnapshot>;
  connectTunnel: (hostId: string) => Promise<void>;
  disconnectTunnel: (hostId: string) => Promise<void>;
  retryTunnel: (hostId: string, forwardId?: string) => Promise<void>;
  loginTunnelBrowser: (input: TunnelLogin) => Promise<{persistent: boolean}>;
  selectTunnelBrowser: (hostId: string, terminalId: string) => Promise<void>;
  importTunnels: (input: TunnelImport) => Promise<TunnelSnapshot>;
  onTunnelsChanged: (listener: (snapshot: TunnelSnapshot) => void) => () => void;
  onTunnelNotice: (listener: (message: string) => void) => () => void;
  onOpenTunnels: (listener: () => void) => () => void;
  resolveTunnelService: (ref: RemoteServiceRef, token: string) => Promise<ResolvedServiceAccess>;
  managesPackagedBackend: boolean;
  backendUrl: string;
  getDevSessionAuth: (backendUrl: string) => Promise<LoginResponse>;
  onAttentionOpenIntent: (
    listener: (intent: AttentionOpenDispatch) => void,
  ) => () => void;
  onAttentionOpenCancelled: (
    listener: (requestId: string) => void,
  ) => () => void;
  authorizeAttentionCompletion: (
    result: AttentionOpenResult,
  ) => Promise<boolean>;
  reportAttentionOpenResult: (result: AttentionOpenResult) => Promise<void>;
  setTerminalBadgeConnections: (connections: TerminalBadgeConnection[]) => Promise<void>;
  getTerminalBadgeStatus: () => Promise<TerminalBadgeStatus>;
  getCompanionEnabled: () => Promise<boolean>;
  onCompanionEnabledChanged: (
    listener: (enabled: boolean) => void,
  ) => () => void;
  publishCompanionPresentation: (
    presentation: CompanionPresentationState,
  ) => Promise<void>;
  getPackagedBackendState: () => Promise<PackagedBackendConnectionState>;
  onPackagedBackendStateChange: (
    listener: (state: PackagedBackendConnectionState) => void,
  ) => () => void;
  restartPackagedBackend: () => Promise<PackagedBackendConnectionState>;
  reloadRuntime: () => Promise<PackagedBackendConnectionState>;
  checkAppServer: () => Promise<boolean>;
  openExternal: (url: string) => Promise<void>;
  selectProjectDirectory: (defaultPath?: string) => Promise<string | null>;
  loadSuijiState: () => Promise<SuijiDesktopState>;
  saveSuijiProfile: (environment: SuijiEnvironment, profile: SuijiProfile) => Promise<void>;
  selectSuijiEnvironment: (environment: SuijiEnvironment) => Promise<void>;
  getRuntimeStats: () => Promise<RuntimeStatsSnapshot>;
  getSystemMonitorSnapshot: () => Promise<SystemMonitorSnapshot>;
  getRuntimeStatusReport: () => Promise<RuntimeStatusReport>;
  copyRuntimeStatusText: (value: string) => Promise<boolean>;
  showRuntimeStatusNotification: (input: {
    capabilityId: RuntimeStatusCapabilityId;
    title: string;
    body: string;
  }) => Promise<boolean>;
  terminalBrowserGetBookmarks: () => Promise<BookmarkResult>;
  terminalBrowserGetPlugins: (profileId: TerminalBrowserProfileId) => Promise<BrowserPluginSnapshot[]>;
  terminalBrowserRunPluginCommand: (request: BrowserPluginCommand) => Promise<BrowserPluginSnapshot[]>;
  terminalBrowserMutateBookmarks: (request: BookmarkMutation) => Promise<BookmarkResult>;
  terminalBrowserGetBookmarkTarget: (tabId: string) => Promise<BookmarkTargetResult>;
  onTerminalBrowserBookmarksChanged: (listener: (snapshot: BookmarkSnapshot) => void) => () => void;
  terminalBrowserNavigate: (
    tabId: string,
    url: string,
    source?: DesktopLocalBrowserSource,
  ) => Promise<TerminalBrowserSnapshot>;
  terminalBrowserInvalidateSource: (connectionId: string) => Promise<void>;
  terminalBrowserSyncSource: (source: DesktopLocalBrowserSource) => Promise<void>;
  terminalBrowserGetWorkspace: (
    profileId: TerminalBrowserProfileId,
  ) => Promise<TerminalBrowserWorkspaceSnapshot>;
  terminalBrowserSleepIdleTabs: (
    profileId: TerminalBrowserProfileId,
  ) => Promise<TerminalBrowserSleepResult>;
  terminalBrowserCreateTab: (
    request: TerminalBrowserCreateTabRequest,
  ) => Promise<void>;
  terminalBrowserRenameGroup: (
    profileId: TerminalBrowserProfileId,
    groupId: string,
    name: string,
  ) => Promise<void>;
  terminalBrowserCloseGroup: (
    profileId: TerminalBrowserProfileId,
    groupId: string,
  ) => Promise<void>;
  terminalBrowserReorderGroupTabs: (
    profileId: TerminalBrowserProfileId,
    groupId: string,
    orderedTabIds: string[],
  ) => Promise<void>;
  terminalBrowserReload: (tabId: string) => Promise<TerminalBrowserSnapshot>;
  terminalBrowserStop: (tabId: string) => Promise<void>;
  terminalBrowserGetFindState: (tabId: string) => Promise<TerminalBrowserFindState>;
  terminalBrowserFind: (tabId: string, command: TerminalBrowserFindCommand) => Promise<void>;
  onTerminalBrowserFindChanged: (listener: (state: TerminalBrowserFindState) => void) => () => void;
  terminalBrowserGoBack: (tabId: string) => Promise<TerminalBrowserSnapshot>;
  terminalBrowserGoForward: (tabId: string) => Promise<TerminalBrowserSnapshot>;
  terminalBrowserSetPresentation: (state: TerminalBrowserPresentationState) => Promise<void>;
  terminalBrowserShow: (tabId: string) => Promise<void>;
  terminalBrowserResolveAssistanceTarget: (
    target: BrowserAssistanceTarget,
    revealPopup?: boolean,
  ) => Promise<string | null>;
  terminalBrowserHide: (tabId: string) => Promise<void>;
  terminalBrowserGetDeviceState: (
    tabId: string,
  ) => Promise<TerminalBrowserDeviceState>;
  terminalBrowserSetDeviceState: (
    tabId: string,
    presetId: TerminalBrowserDevicePresetId,
  ) => Promise<TerminalBrowserDeviceState>;
  terminalBrowserSetDisplayScale: (
    tabId: string,
    factor: number,
  ) => Promise<TerminalBrowserDisplayScaleState>;
  terminalBrowserSetMinimumViewportWidth: (
    tabId: string,
    width: TerminalBrowserMinimumViewportWidth,
  ) => Promise<TerminalBrowserMinimumViewportWidthState>;
  terminalBrowserSetBounds: (
    tabId: string,
    bounds: TerminalBrowserBounds | null,
  ) => Promise<void>;
  terminalBrowserOpenDevTools: (tabId: string) => Promise<void>;
  terminalBrowserOpenToolMenu: (
    request: TerminalBrowserToolMenuRequest,
  ) => Promise<TerminalBrowserToolMenuAction | null>;
  terminalBrowserGetCdpProxyInfo: (
    tabId: string,
  ) => Promise<TerminalBrowserCdpProxyInfo>;
  terminalBrowserGetHeaderRules: (
    profileId: TerminalBrowserProfileId,
  ) => Promise<TerminalBrowserHeaderState>;
  terminalBrowserSetHeaderRules: (
    profileId: TerminalBrowserProfileId,
    rules: TerminalBrowserHeaderState["rules"],
    expectedRevision?: string,
  ) => Promise<TerminalBrowserHeaderState>;
  onTerminalBrowserHeaderRulesChanged: (
    listener: (data: { profileId: TerminalBrowserProfileId; state: TerminalBrowserHeaderState }) => void,
  ) => () => void;
  terminalBrowserRestoreProfilePreferences: () => Promise<TerminalBrowserProfilePreferences>;
  terminalBrowserGetProfilePreferences: () => Promise<TerminalBrowserProfilePreferences>;
  terminalBrowserUpdateProfilePreferences: (
    update: TerminalBrowserProfilePreferenceUpdate,
  ) => Promise<TerminalBrowserProfilePreferences>;
  terminalBrowserGetProfileRuntimes: () => Promise<
    TerminalBrowserProfileRuntimeState[]
  >;
  terminalBrowserSetProfileProxyMode: (
    profileId: TerminalBrowserProfileId,
    proxyMode: TerminalBrowserProfileProxyMode,
  ) => Promise<TerminalBrowserProfileRuntimeState>;
  terminalBrowserResolveProfile: (
    request: ResolveTerminalBrowserProfileRequest,
  ) => Promise<ResolvedTerminalBrowserProfile>;
  openAgentObserverTerminal: (source: { connectionId: string; terminalSessionId: string }) => Promise<void>;
  onAgentObserverTerminal: (listener: (source: { connectionId: string; terminalSessionId: string }) => void) => () => void;
  openAgentObserver: () => Promise<void>;
  agentObserverWindows: (selected: string[]) => Promise<AgentObserverWindowFrame[]>;
  agentObserverSimulators: (continuous: string[]) => Promise<AgentObserverSimulatorFrame[]>;
  terminalBrowserAutomationGetSnapshot: () => Promise<TerminalBrowserAutomationSnapshot>;
  terminalBrowserAutomationSetViewState: (
    request: TerminalBrowserAutomationViewStateRequest,
  ) => Promise<void>;
  terminalBrowserAutomationAcknowledgeFrame: (
    request: TerminalBrowserAutomationFrameAcknowledgeRequest,
  ) => Promise<void>;
  onTerminalBrowserAutomationStateChanged: (
    listener: (snapshot: TerminalBrowserAutomationSnapshot) => void,
  ) => () => void;
  onTerminalBrowserAutomationFrame: (
    listener: (frame: TerminalBrowserAutomationFrame) => void,
  ) => () => void;
  terminalBrowserOpenWhistleConsole: (
    profileId: TerminalBrowserProfileId,
  ) => Promise<void>;
  terminalBrowserCloseTab: (tabId: string) => Promise<void>;
  terminalBrowserAnnotationStart: (
    tabId: string,
  ) => Promise<TerminalBrowserAnnotationState>;
  terminalBrowserAnnotationStop: (
    tabId: string,
  ) => Promise<TerminalBrowserAnnotationState>;
  terminalBrowserAnnotationList: (
    tabId: string,
  ) => Promise<TerminalBrowserAnnotationState>;
  terminalBrowserAnnotationSetSelecting: (
    tabId: string,
    selecting: boolean,
  ) => Promise<TerminalBrowserAnnotationState>;
  terminalBrowserAnnotationSetSubmitting: (
    tabId: string,
    submitting: boolean,
  ) => Promise<TerminalBrowserAnnotationState>;
  terminalBrowserAnnotationDelete: (
    tabId: string,
    annotationId: string,
  ) => Promise<TerminalBrowserAnnotationState>;
  terminalBrowserAnnotationFocus: (
    tabId: string,
    annotationId: string,
  ) => Promise<TerminalBrowserAnnotationState>;
  terminalBrowserAnnotationSubmit: (
    tabId: string,
  ) => Promise<TerminalBrowserAnnotationSubmission>;
  onTerminalBrowserStateChanged: (
    listener: (event: TerminalBrowserStateChangedEvent) => void,
  ) => () => void;
  onTerminalBrowserProfileChanged: (
    listener: (event: TerminalBrowserProfileChangedEvent) => void,
  ) => () => void;
  onTerminalBrowserAnnotationUpdated: (
    listener: (data: TerminalBrowserAnnotationUpdate) => void,
  ) => () => void;
  beep: () => void;
}

export type RunweaveElectronHostBridge = Pick<
  RunweaveElectronBridge,
  "isElectron" | "platform"
> &
  Partial<Omit<RunweaveElectronBridge, "isElectron" | "platform">>;
