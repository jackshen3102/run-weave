import Combine
import Foundation

@MainActor
final class TerminalSessionMetricsModel: ObservableObject {
  static let runningRefetchIntervalNanoseconds: UInt64 = 10_000_000_000
  static let staleInterval: TimeInterval = 15
  static let manualRefreshMinGap: TimeInterval = 2

  private struct Signal: Equatable {
    let eligible: Bool
    let provider: String?
    let threadID: String?
    let panelID: String?
    let requestPanelID: String?
    let isSideChat: Bool
    let identity: String
    let running: Bool
    let stateKind: String?
    let lastThreadUpdatedAt: String?
    let conversationRevision: String?
    let completionRevision: Int?
  }

  @Published var showingDetail = false
  @Published var showingHandoff = false
  @Published private(set) var metrics: TerminalConversation.SessionMetrics?
  @Published private(set) var target: TerminalConversation.Target?
  @Published private(set) var refreshing = false
  @Published private(set) var workspaceRevision = 0

  var isPresentingSheet: Bool { showingDetail || showingHandoff }

  private weak var session: AppSession?
  private weak var controller: SessionController?
  private let terminalID: String
  private let connectionScope: String?
  private var panelWorkspace: TerminalPanelWorkspace?
  private var panelSubscription: AnyCancellable?
  private var panelFetchTask: Task<Void, Never>?
  private var panelHydratedGeneration: Int?
  private var panelsUnsupportedGeneration: Int?
  private var sequence = 0
  private var inFlight: Task<Void, Never>?
  private var lastFetchedAt: Date?
  private var lastSignal: Signal?
  private var lastActive = false
  private var unsupportedGeneration: Int?

  init(session: AppSession, controller: SessionController, terminalID: String) {
    self.session = session
    self.controller = controller
    self.terminalID = terminalID
    let scope = session.connection?.scope
    connectionScope = scope
    panelWorkspace = session.panelWorkspaces.workspace(scope: scope, terminalID: terminalID)
    panelSubscription = session.panelWorkspaces
      .publisher(scope: scope, terminalID: terminalID)
      .sink { [weak self] workspace in
        self?.receivePanelWorkspace(workspace)
      }
  }

  var provider: String? {
    target?.provider ?? lastSignal?.provider
  }

  var threadID: String? {
    target?.threadId ?? lastSignal?.threadID
  }

  var handoffSource: ContextHandoffExpectedSource? {
    guard let target, !target.threadId.isEmpty, !target.provider.isEmpty else { return nil }
    if lastSignal?.isSideChat == true { return nil }
    if let panel = panelWorkspace?.panel(id: target.panelId),
      let ctx = panel.codexContext, !ctx.closed {
      guard let primary = ctx.primaryThreadId, !primary.isEmpty, target.threadId == primary else {
        return nil
      }
    }
    return ContextHandoffExpectedSource(
      panelID: target.panelId ?? lastSignal?.panelID,
      threadID: target.threadId,
      provider: target.provider
    )
  }

  func displayTargetLabel(fallbackTitle: String) -> String {
    if let alias = panelWorkspace?.activePanel?.alias?.trimmingCharacters(in: .whitespacesAndNewlines),
      !alias.isEmpty {
      return alias
    }
    return fallbackTitle
  }

  private var current: Bool {
    guard let session, let controller else { return false }
    return session.connection?.scope == connectionScope
      && session.terminal?.id == terminalID
      && session.terminalController === controller
  }

  private var canRead: Bool {
    guard current, let session else { return false }
    return session.foreground
      && session.authenticated
      && session.health.status == .online
      && unsupportedGeneration != session.generation
  }

  func sync(snapshot: TerminalPresentationSnapshot, active: Bool) {
    let becameActive = !lastActive && active
    lastActive = active

    if active, canRead, let session {
      let needsHydration = panelWorkspace == nil && panelsUnsupportedGeneration != session.generation
      if needsHydration || (becameActive && panelsUnsupportedGeneration != session.generation) {
        refreshPanelWorkspace(force: becameActive || panelHydratedGeneration != session.generation)
      }
      // Wait for initial panel hydration on capable Backends before issuing metrics queries
      // so multi-panel and managed Codex side-chat targets resolve accurately on the first fetch.
      if needsHydration { return }
    }

    let signal = resolveSignal(from: snapshot, workspace: panelWorkspace)
    guard signal.eligible else {
      clear()
      return
    }

    let previous = lastSignal
    lastSignal = signal

    if previous?.identity != signal.identity {
      if previous != nil || !loadedTargetMatches(signal) {
        clearLoadedData()
      }
      if active && canRead {
        startFetch()
      }
      return
    }

    let turnSettled = previous?.running == true && !signal.running
    let enteredShell = previous?.stateKind != "shell_idle" && signal.stateKind == "shell_idle"
    let threadUpdated =
      (signal.lastThreadUpdatedAt != nil && signal.lastThreadUpdatedAt != previous?.lastThreadUpdatedAt)
      || (signal.conversationRevision != nil && signal.conversationRevision != previous?.conversationRevision)
      || (signal.completionRevision != nil && signal.completionRevision != previous?.completionRevision)
    let stale = lastFetchedAt.map { Date().timeIntervalSince($0) >= Self.staleInterval } ?? true

    if active && canRead && (turnSettled || enteredShell || threadUpdated || stale) {
      startFetch()
    }
  }

  func pollWhileRunning() async {
    while !Task.isCancelled, canRead, lastSignal?.eligible == true, lastSignal?.running == true {
      do {
        try await Task.sleep(nanoseconds: Self.runningRefetchIntervalNanoseconds)
      } catch {
        return
      }
      guard !Task.isCancelled, canRead, lastSignal?.eligible == true, lastSignal?.running == true else {
        return
      }
      if !refreshing {
        await performFetch()
      }
    }
  }

  func refreshOnOpen() {
    guard canRead, !refreshing else { return }
    if let session, panelsUnsupportedGeneration != session.generation {
      refreshPanelWorkspace(force: true)
    }
    guard lastSignal?.eligible == true else { return }
    if let lastFetchedAt, Date().timeIntervalSince(lastFetchedAt) < Self.manualRefreshMinGap {
      return
    }
    startFetch()
  }

  func manualRefresh() {
    guard canRead, !refreshing else { return }
    if let session, panelsUnsupportedGeneration != session.generation {
      refreshPanelWorkspace(force: true)
    }
    guard lastSignal?.eligible == true else { return }
    startFetch()
  }

  func suspend() {
    sequence += 1
    inFlight?.cancel()
    inFlight = nil
    panelFetchTask?.cancel()
    panelFetchTask = nil
    refreshing = false
    lastActive = false
  }

  func resetForGenerationChange() {
    suspend()
    if let generation = session?.generation {
      if unsupportedGeneration != generation { unsupportedGeneration = nil }
      if panelsUnsupportedGeneration != generation { panelsUnsupportedGeneration = nil }
      panelHydratedGeneration = nil
    }
    lastFetchedAt = nil
  }

  private func receivePanelWorkspace(_ workspace: TerminalPanelWorkspace) {
    guard current, workspace.terminalSessionId == terminalID else { return }
    if panelWorkspace == workspace { return }
    panelWorkspace = workspace
    workspaceRevision += 1
  }

  private func refreshPanelWorkspace(force: Bool) {
    guard current, let session, session.foreground, session.authenticated,
      session.health.status == .online, panelsUnsupportedGeneration != session.generation
    else { return }
    if !force, panelFetchTask != nil { return }
    if !force, panelHydratedGeneration == session.generation, panelWorkspace != nil { return }
    panelFetchTask?.cancel()
    let generation = session.generation
    let scope = connectionScope
    panelFetchTask = Task { [weak self] in
      defer { self?.panelFetchTask = nil }
      do {
        let workspace = try await session.withConnection(reportFailure: false) { api in
          try await api.terminalPanels(id: self?.terminalID ?? "")
        }
        try Task.checkCancellation()
        guard let self, self.current, session.generation == generation else { return }
        self.panelHydratedGeneration = generation
        session.panelWorkspaces.store(workspace, scope: scope)
        let wasNil = self.panelWorkspace == nil
        let changed = self.panelWorkspace != workspace
        if changed {
          self.panelWorkspace = workspace
        }
        if wasNil || changed {
          self.workspaceRevision += 1
        }
      } catch {
        if error is CancellationError || isRequestCancellation(error) { return }
        guard let self, self.current, session.generation == generation else { return }
        if case APIError.http(let status) = error, [400, 404, 501].contains(status) {
          self.panelsUnsupportedGeneration = generation
          self.workspaceRevision += 1
        } else if self.panelWorkspace == nil {
          // Allow fallback to HomeTerminal snapshot on transient panel lookup failure.
          self.panelsUnsupportedGeneration = generation
          self.workspaceRevision += 1
        }
      }
    }
  }

  private func loadedTargetMatches(_ signal: Signal) -> Bool {
    guard let target else { return false }
    if let provider = signal.provider, target.provider != provider { return false }
    if let threadID = signal.threadID, target.threadId != threadID { return false }
    if let reqPanel = signal.requestPanelID, target.panelId != reqPanel { return false }
    return true
  }

  private func clear() {
    sequence += 1
    inFlight?.cancel()
    inFlight = nil
    refreshing = false
    lastSignal = nil
    clearLoadedData()
  }

  private func clearLoadedData() {
    metrics = nil
    target = nil
    lastFetchedAt = nil
  }

  private func startFetch() {
    sequence += 1
    inFlight?.cancel()
    let ticket = sequence
    inFlight = Task { [weak self] in
      await self?.performFetch(ticket: ticket)
    }
  }

  private func performFetch(ticket existingTicket: Int? = nil) async {
    guard canRead, let session, let signal = lastSignal, signal.eligible else { return }
    let ticket: Int
    if let existingTicket {
      ticket = existingTicket
    } else {
      sequence += 1
      ticket = sequence
    }
    let generation = session.generation
    let expectedProvider = signal.provider
    let expectedThreadID = signal.threadID
    let requestPanelID = signal.requestPanelID
    refreshing = true
    defer {
      if sequence == ticket {
        refreshing = false
        inFlight = nil
      }
    }

    do {
      let response = try await session.withConnection(reportFailure: false) { api in
        try await api.terminalConversation(
          id: self.terminalID,
          panelID: requestPanelID,
          expectedThreadID: expectedThreadID,
          metricsOnly: true
        )
      }
      try Task.checkCancellation()
      guard current, sequence == ticket, session.generation == generation else { return }
      guard lastSignal?.identity == signal.identity else { return }

      if response.availability == "available",
        let loadedTarget = response.target,
        (expectedProvider == nil || loadedTarget.provider == expectedProvider),
        (expectedThreadID == nil || loadedTarget.threadId == expectedThreadID),
        (requestPanelID == nil || loadedTarget.panelId == requestPanelID),
        let loaded = response.sessionMetrics,
        loaded.hasAnyValue
      {
        metrics = loaded
        target = loadedTarget
        lastFetchedAt = Date()
      } else {
        metrics = nil
        target = nil
        lastFetchedAt = Date()
      }
    } catch {
      if error is CancellationError || isRequestCancellation(error) { return }
      guard current, sequence == ticket, session.generation == generation else { return }
      if isMetricsOnlyUnsupported(error) {
        unsupportedGeneration = generation
        clearLoadedData()
        return
      }
      if (error as? TerminalConversationFailure)?.code == "CONVERSATION_TARGET_CHANGED" {
        clearLoadedData()
        if panelsUnsupportedGeneration != generation {
          refreshPanelWorkspace(force: true)
        }
      }
    }
  }

  private func isMetricsOnlyUnsupported(_ error: Error) -> Bool {
    if case APIError.http(let status) = error, [400, 404, 501].contains(status) {
      return true
    }
    if let failure = error as? TerminalConversationFailure, failure.code == "INVALID_REQUEST" {
      return true
    }
    return false
  }

  private func resolveSignal(
    from snapshot: TerminalPresentationSnapshot,
    workspace: TerminalPanelWorkspace?
  ) -> Signal {
    if let panel = workspace?.activePanel {
      return resolvePanelSignal(panel: panel, snapshot: snapshot)
    }
    return resolveSnapshotFallbackSignal(snapshot: snapshot)
  }

  private func resolvePanelSignal(
    panel: TerminalPanelItem,
    snapshot: TerminalPresentationSnapshot
  ) -> Signal {
    let panelID = panel.panelId
    let requestPanelID = panelID == "default" ? nil : panelID
    let panelAgent = panel.terminalState?.agent
    let panelState = panel.terminalState?.state

    if let ctx = panel.codexContext {
      guard !ctx.closed, let displayedThreadID = ctx.displayedThreadId, !displayedThreadID.isEmpty else {
        return Signal(
          eligible: false, provider: "codex", threadID: nil, panelID: panelID,
          requestPanelID: requestPanelID, isSideChat: false,
          identity: "\(panelID):codex:", running: false, stateKind: panelState,
          lastThreadUpdatedAt: panel.lastThreadUpdatedAt,
          conversationRevision: snapshot.conversationRevision,
          completionRevision: snapshot.completionRevision
        )
      }
      let eligible = panelAgent == nil || panelAgent == "codex"
      let running = panel.status != "exited" && ctx.displayedRunning
      return Signal(
        eligible: eligible,
        provider: "codex",
        threadID: displayedThreadID,
        panelID: panelID,
        requestPanelID: requestPanelID,
        isSideChat: ctx.isDisplayingSideChat,
        identity: "\(panelID):codex:\(displayedThreadID)",
        running: running,
        stateKind: panelState,
        lastThreadUpdatedAt: panel.lastThreadUpdatedAt,
        conversationRevision: snapshot.conversationRevision,
        completionRevision: snapshot.completionRevision
      )
    }

    let threadID = panel.threadId ?? panel.lastThreadId
    let provider = panel.threadId != nil ? (panel.threadProvider ?? "codex") : panel.lastThreadProvider
    let supportedProvider = provider == "codex" || provider == "agy"
    let agentCompatible = panelAgent == nil || panelAgent == provider
    let shellWithoutActiveThread = panelState == "shell_idle" && panel.threadId == nil
    let eligible =
      supportedProvider
      && agentCompatible
      && threadID != nil && !(threadID?.isEmpty ?? true)
      && !shellWithoutActiveThread
    let running =
      panel.status != "exited"
      && (panelState == "agent_running" || panel.programStatus?.state == "working")

    return Signal(
      eligible: eligible,
      provider: provider,
      threadID: threadID,
      panelID: panelID,
      requestPanelID: requestPanelID,
      isSideChat: false,
      identity: "\(panelID):\(provider ?? ""):\(threadID ?? "")",
      running: running,
      stateKind: panelState,
      lastThreadUpdatedAt: panel.lastThreadUpdatedAt,
      conversationRevision: snapshot.conversationRevision,
      completionRevision: snapshot.completionRevision
    )
  }

  private func resolveSnapshotFallbackSignal(snapshot: TerminalPresentationSnapshot) -> Signal {
    if let parsedKey = SessionMetricsFormatting.parseConversationKey(snapshot.conversationKey) {
      let panelID = parsedKey.panelID ?? snapshot.activePanelId
      let requestPanelID = (panelID == nil || panelID == "default") ? nil : panelID
      let supportedProvider = parsedKey.provider == "codex" || parsedKey.provider == "agy"
      let running =
        snapshot.status != "exited"
        && (snapshot.state?.state == "agent_running" || snapshot.programStatus?.state == "working")
      // Explicit panel-scoped conversationKey from Backend must not be vetoed by aggregated terminal agent.
      return Signal(
        eligible: supportedProvider,
        provider: parsedKey.provider,
        threadID: parsedKey.threadID,
        panelID: panelID,
        requestPanelID: requestPanelID,
        isSideChat: false,
        identity: "\(panelID ?? ""):\(parsedKey.provider):\(parsedKey.threadID)",
        running: running,
        stateKind: snapshot.state?.state,
        lastThreadUpdatedAt: snapshot.lastThreadUpdatedAt,
        conversationRevision: snapshot.conversationRevision,
        completionRevision: snapshot.completionRevision
      )
    }

    guard (snapshot.panelCount ?? 0) <= 1 else {
      return Signal(
        eligible: false, provider: nil, threadID: nil, panelID: snapshot.activePanelId,
        requestPanelID: nil, isSideChat: false, identity: "",
        running: false, stateKind: snapshot.state?.state,
        lastThreadUpdatedAt: snapshot.lastThreadUpdatedAt,
        conversationRevision: snapshot.conversationRevision,
        completionRevision: snapshot.completionRevision
      )
    }

    let threadID = snapshot.threadId ?? snapshot.lastThreadId
    let provider = snapshot.threadId != nil ? (snapshot.threadProvider ?? "codex") : snapshot.lastThreadProvider
    let supportedProvider = provider == "codex" || provider == "agy"
    let agent = snapshot.state?.agent
    let agentCompatible = agent == nil || agent == provider
    let shellWithoutActiveThread = snapshot.state?.state == "shell_idle" && snapshot.threadId == nil
    let eligible =
      supportedProvider
      && agentCompatible
      && threadID != nil && !(threadID?.isEmpty ?? true)
      && !shellWithoutActiveThread
    let running =
      snapshot.status != "exited"
      && (snapshot.state?.state == "agent_running" || snapshot.programStatus?.state == "working")
    let panelID = snapshot.activePanelId
    let requestPanelID = (panelID == nil || panelID == "default") ? nil : panelID

    return Signal(
      eligible: eligible,
      provider: provider,
      threadID: threadID,
      panelID: panelID,
      requestPanelID: requestPanelID,
      isSideChat: false,
      identity: "\(panelID ?? ""):\(provider ?? ""):\(threadID ?? "")",
      running: running,
      stateKind: snapshot.state?.state,
      lastThreadUpdatedAt: snapshot.lastThreadUpdatedAt,
      conversationRevision: snapshot.conversationRevision,
      completionRevision: snapshot.completionRevision
    )
  }
}
