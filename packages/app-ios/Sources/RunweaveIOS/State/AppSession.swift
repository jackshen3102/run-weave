import Combine
import RunweaveBrowser
import Foundation
import SwiftUI
import Network

/// One active connection owns its requests, overview, event stream and terminal route.
@MainActor
final class AppSession: ObservableObject {
  @Published var connection: BackendConnection?
  @Published var authenticated = false {
    didSet {
      if oldValue && !authenticated { resetConnectionBrowserIdentity() }
      if oldValue != authenticated { knowledgeInbox.reset(api: authenticated ? api : nil); syncAgentProviders(authenticated: authenticated); syncBrowserSession() }
      if !authenticated { showingDailyOverview = false; showingScheduledTasks = false; showingEnergyMonitor = false; showingDevelopmentResources = false; scheduledSource = nil }
    }
  }
  @Published var checking = false
  let home = HomeState()
  let subtasks = TerminalSubtaskStore()
  let drafts = TerminalDraftStore()
  @Published var writing = false
  var attentionRetention: AttentionRetentionStore { home.attentionRetention }
  @Published var health = DeviceHealthSnapshot()
  @Published var error: String?
  @Published var showingEnergyMonitor = false
  @Published var showingDevelopmentResources = false
  @Published var showingScheduledTasks = false
  @Published var showingDailyOverview = false
  @Published var scheduledSource: ScheduledTaskSource?
  @Published var terminal: TerminalDetails?
  @Published private(set) var terminalController: SessionController?
  // Retained when expired authentication dismisses the terminal, scoped to the active connection.
  private(set) var terminalDrafts: [String: String] {
    get { drafts.text }
    set { drafts.replaceText(newValue); scheduleDraftSave() }
  }
  private(set) var suppressedQuickInputDrafts: Set<String> {
    get { drafts.suppressed }
    set { drafts.replaceSuppressed(newValue) }
  }
  private(set) var unconfirmedInputDrafts: Set<String> {
    get { drafts.unconfirmed }
    set { drafts.replaceUnconfirmed(newValue) }
  }
  private(set) var draftRevisions: [String: UUID] = [:]
  let browser = BrowserSession(configuration: BrowserPresentationConfiguration(
    applicationName: "Runweave", returnLabel: "回终端",
    clearDataMessage: "清除此 App 全部内置网站的登录与存储数据？网页将关闭，不影响电脑连接或终端草稿。网站登录独立于电脑连接。"))
  let browserPresentation = BrowserPresentationCoordinator()
  var lastActiveBrowserSource: BrowserContext?
  var scheduledNavigationState = ScheduledNavigationState()
  let terminalQuestions = TerminalQuestionsModel()
  let knowledgeInbox = KnowledgeInboxModel()
  let deviceStatus = DeviceStatusStore()
  let attachmentDrafts = TerminalAttachmentDrafts()
  let agentSettingsCache = TerminalAgentSettingsStore(); let panelWorkspaces = TerminalPanelWorkspaceStore(); @Published var agentProviders: AgentProvidersCatalog = .fallback; var agentProvidersTask: Task<Void, Never>?
  let draftArchive = ConnectionDraftArchive()
  var draftSaveTask: Task<Void, Never>?
  var subtaskAttentionSubscription: AnyCancellable?
  var changingDraftScope = false
  var unreadableDraftScopes = Set<String>()

  init() {
    MobileAnalytics.observeBrowser(browser)
    attachmentDrafts.onChange = { [weak self] in self?.scheduleDraftSave() }
    subtaskAttentionSubscription = Publishers.Merge(subtasks.changes, home.changes)
      .sink { [weak self] in self?.syncSubtaskAttentionIDs() }
    configureBrowser()
    startNetworkMonitoring()
  }

  deinit { networkMonitor.cancel() }
  let networkMonitor = NWPathMonitor()
  var networkSignature: String?
  var networkPath: NWPath?
  var healthRevision = 0
  var lastServiceInstanceID: String?
  var lastRuntimeReleaseID: String?

  var api: APIClient?
  var reconnectRequest = 0
  var routeRecoveryTask: Task<Void, Never>?
  var routeRecoveryRequested = false
  @Published var replacingTransport = false
  var routeLoginRequired = false
  var routeResolver: ConnectionRouteResolver? { connection.map { ConnectionRouteResolver.forComputer($0) } }
  @Published var generation = 0 { didSet { terminalQuestions.reset() } }
  // Read-only browser ownership survives transport recovery. Requests still use
  // generation; logout and terminal/connection replacement retire the browser identity.
  @Published var browserGeneration = UUID()
  @Published var connectionBrowserGeneration = UUID()

  // Mutated by the attention extension; scoped to this connection generation.

  @Published var openingNextCompletion = false

  var bellTasks: [String: Task<Void, Never>] = [:]
  private(set) var overviewRevision = 0
  var pendingOverviewEvents: [TerminalEvent] = []
  var overviewTask: Task<Void, Never>?
  var overviewReloadRequested = false
  var probeTask: Task<Void, Never>?
  var resumeTask: Task<Void, Never>?
  private var routeRequest = 0
  var events: EventStream?
  @Published private(set) var foreground = true
  private var loadingRequest = 0
  var canWrite: Bool { !replacingTransport && authenticated && health.status == .online && foreground && !writing }
  @Published var reconnectingTerminal = false
  // A Home read does not own the current terminal's reconnect operation.
  var canReconnect: Bool { authenticated && foreground && !writing && !reconnectingTerminal }

  func discardDraftContents(_ value: BackendConnection) {
    guard connection?.scope == value.scope else { return }
    changingDraftScope = true
    drafts.clearContents()
    draftRevisions.removeAll()
    terminalDrafts.removeAll()
    attachmentDrafts.clear()
    changingDraftScope = false
  }

  func activate(_ connection: BackendConnection?) async {
    routeResolver?.onInvalidated = nil
    routeResolver?.cancel()
    reconnectRequest += 1
    routeLoginRequired = false
    let returnToScheduledTasks = showingScheduledTasks
    let returnToDailyOverview = showingDailyOverview
    generation += 1
    healthRevision += 1
    lastServiceInstanceID = nil
    lastRuntimeReleaseID = nil
    let epoch = generation
    let previous = api
    api = nil
    stopResources()
    saveDraftsNow()
    changingDraftScope = true
    error = nil
    home.resetScope()
    drafts.resetScope()
    let drafts = archivedDrafts(connection)
    terminalDrafts = drafts.text
    suppressedQuickInputDrafts = drafts.suppressedQuickInputs
    unconfirmedInputDrafts = drafts.unconfirmedInputs
    draftRevisions.removeAll()
    attachmentDrafts.restore(drafts.attachments)
    changingDraftScope = false
    metadataWrites.removeAll()
    deviceStatus.reset()
    let previousScope = self.connection?.scope; self.connection = connection
    if previousScope != connection?.scope { resetConnectionBrowserIdentity(rotateTerminal: false) }
    reconnectingTerminal = false; openingNextCompletion = false; authenticated = false; syncBrowserSession()
    overview = nil; attentionSnapshot = nil
    attentionRetention.activate(scope: connection?.scope)
    attentionRetention.setForeground(foreground)
    subtasks.activate(scope: connection?.scope)
    checking = true
    loading = false
    writing = false
    health = DeviceHealthSnapshot()
    await previous?.close()
    guard generation == epoch else { return }
    guard let connection else {
      checking = false
      return
    }
    if let credentials = try? ComputerCredentialSession.shared(account: connection.credentialAccount) {
      authenticated = await credentials.hasCredentials()
    }
    do {
      let resolver = ConnectionRouteResolver.forComputer(connection)
      resolver.onInvalidated = { [weak self] in
        Task { await self?.reconnectRoutes() }
      }
      let client = try await resolver.resolve(force: true)
      guard generation == epoch, !Task.isCancelled else { return }
      api = client
      recordConnection("connection.activated", ["path": networkSignature ?? "unknown"])
      authenticated = await client.hasCredentials()
      guard generation == epoch, !Task.isCancelled else { return }
      // Restored credentials may have set authenticated before the API was available.
      knowledgeInbox.reset(api: authenticated ? client : nil)
      checking = false
      health.status = .online
      if authenticated { await reload() }
      if generation == epoch, authenticated {
        if returnToScheduledTasks { showingScheduledTasks = true }
        if returnToDailyOverview { showingDailyOverview = true }
      }
    } catch {
      guard generation == epoch else { return }
      checking = false
      guard !Task.isCancelled, !isRequestCancellation(error) else { return }
      self.error = displayError(error)
      health.status = .offline
      health.message = displayError(error)
      if case APIError.refreshResultUnknown = error { await prepareRelogin() }
      else if case APIError.credentialsUnavailable = error { await prepareRelogin() }
      else if case ConnectionIdentityFailure.loginRequired(let url) = error { await prepareRelogin(url: url) }
      else { scheduleProbe(epoch: epoch) }
    }
  }

  func logout() async {
    guard let api else { return }
    generation += 1
    reconnectRequest += 1
    routeResolver?.cancel()
    stopResources()
    forgetDrafts(connection)
    attentionRetention.forget()
    subtasks.forget()
    changingDraftScope = true
    suppressedQuickInputDrafts.removeAll()
    unconfirmedInputDrafts.removeAll()
    draftRevisions.removeAll()
    terminalDrafts.removeAll()
    attachmentDrafts.clear()
    changingDraftScope = false; authenticated = false
    resetConnectionBrowserIdentity(); syncBrowserSession()
    metadataWrites.removeAll()
    overview = nil; attentionSnapshot = nil
    loading = false
    writing = false
    if let connection { await NotificationCoordinator.shared.disable(connection, client: api) }
    do { try await api.logout() } catch { self.error = displayError(error) }
  }

  func refresh() async {
    let epoch = generation
    await probe(epoch: epoch)
    guard generation == epoch else { return }
    if authenticated, health.status == .online { await reload() }
  }

  @discardableResult
  func reload() async -> Bool {
    guard let api, authenticated, foreground else { return false }
    guard !loading else {
      overviewReloadRequested = true
      return false
    }
    let epoch = generation
    loadingRequest += 1
    let request = loadingRequest
    let revision = overviewRevision
    pendingOverviewEvents.removeAll(keepingCapacity: true)
    loading = true
    defer {
      if generation == epoch, request == loadingRequest {
        loading = false
        if overviewReloadRequested { scheduleReload() }
      }
    }
    do {
      var value = try await api.overview()
      guard generation == epoch, request == loadingRequest, !Task.isCancelled else { return false }
      // Structural changes require a fresh snapshot. State/metadata updates are replayed below,
      // so a busy real Backend cannot indefinitely invalidate otherwise usable snapshots.
      if revision != overviewRevision {
        overviewReloadRequested = true
        return false
      }
      HomeOverviewEventPatcher.patch(pendingOverviewEvents, into: &value)
      pendingOverviewEvents.removeAll(keepingCapacity: true)
      HomeOverviewEventPatcher.preserveConversationPreviews(from: overview, into: &value)
      overview = value
      if let id = terminal?.id, let updated = value.sessions.first(where: { $0.id == id }),
        terminal?.projectId != updated.projectId {
        terminal?.projectId = updated.projectId
      }
      if health.status != .online { health.status = .online }
      if error != nil { error = nil }
      startEvents()
      subtasks.scheduleRefresh(session: self, immediate: !subtasks.hasLoaded)
      loading = false
      return true
    } catch {
      guard generation == epoch, request == loadingRequest, !Task.isCancelled else { return false }
      await handle(error, epoch: epoch)
    }
    if generation == epoch, request == loadingRequest { loading = false }
    return false
  }

  func canEditTerminal(_ id: String) -> Bool {
    canWrite && !metadataWrites.contains(id)
  }

  func mergeCompletionAcknowledgement(_ value: TerminalCompletionAcknowledgement) {
    overviewRevision += 1
    if let index = overview?.sessions.firstIndex(where: { $0.id == value.terminalSessionId }) {
      overview?.sessions[index].completionRevision = max(
        overview?.sessions[index].completionRevision ?? 0, value.completionRevision)
      overview?.sessions[index].acknowledgedCompletionRevision = max(
        overview?.sessions[index].acknowledgedCompletionRevision ?? 0,
        value.acknowledgedCompletionRevision)
    }
    scheduleReload()
  }

  func updateTerminal(_ id: String, change: TerminalMetadataChange) async throws {
    guard canEditTerminal(id), let api else { throw APIError.offline }
    let epoch = generation
    metadataWrites.insert(id)
    defer { if epoch == generation { metadataWrites.remove(id) } }
    let value: UpdatedTerminal
    do {
      value = try await api.updateTerminal(id: id, change: change)
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
    } catch {
      if epoch == generation { await handle(error, epoch: epoch) }
      throw error
    }
    // Invalidate every snapshot begun before this successful write.
    overviewRevision += 1
    loadingRequest += 1
    loading = false
    if var current = overview {
      HomeOverviewEventPatcher.applyMetadataChange(change, value: value, into: &current)
      overview = current
    }
    if case .alias = change, terminal?.id == id { terminal?.alias = value.alias }
    if case .project = change, terminal?.id == id { terminal?.projectId = value.projectId }
    let refreshed = await reload()
    guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
    if !refreshed { error = "已保存，列表刷新失败，请刷新列表。" }
  }

  func createProject(name: String, path: String?) async throws -> TerminalProject {
    guard canWrite, let api else { throw APIError.offline }
    let epoch = generation
    writing = true
    defer { if epoch == generation { writing = false } }
    do {
      let value = try await api.createProject(name: name, path: path)
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      await reload()
      return value
    } catch {
      if epoch == generation { await handle(error, epoch: epoch) }
      throw error
    }
  }

  func createTerminal(projectID: String) async {
    guard canWrite, let api else {
      error = APIError.offline.localizedDescription
      return
    }
    let epoch = generation
    writing = true
    defer { if epoch == generation { writing = false } }
    do {
      let value = try await api.createTerminal(projectID: projectID)
      guard epoch == generation, !Task.isCancelled else { return }
      await reload()
      guard epoch == generation else { return }
      await openTerminal(value.terminalSessionId)
    } catch { if epoch == generation { await handle(error, epoch: epoch) } }
  }

  @Published var requestedConversation: TerminalConversation.Target?

  func openTerminal(_ id: String, requireUnreadCompletion: Bool = false) async {
    // A tap during recovery must use the transport delivered by that recovery.
    let computerID = connection?.id
    routeRequest += 1
    let route = routeRequest
    if let recovery = routeRecoveryTask { await recovery.value }
    guard connection?.id == computerID, routeRequest == route, foreground, !Task.isCancelled else { return }
    guard health.status == .online else {
      error = health.message
      return
    }
    guard let api else { return }
    let revision = overview?.sessions.first { $0.id == id }?.completionRevision ?? 0
    let epoch = generation
    do {
      let details = try await api.details(id: id)
      guard epoch == generation, !Task.isCancelled else { return }
      guard routeRequest == route else { return }
      if requireUnreadCompletion {
        guard nextCompletionTerminals.contains(where: { $0.id == id }) else { return }
      }
      closeTerminal()
      let controller = SessionController(api: api, terminalID: id)
      terminalController = controller; terminal = details
      syncBrowserSession()
      showingDailyOverview = false; showingScheduledTasks = false; showingEnergyMonitor = false; showingDevelopmentResources = false; scheduledSource = nil
      if health.status == .online, foreground { controller.connect() }
      clearBellMarker(id)
      await acknowledgeTerminal(id, revision: revision)
    } catch { if epoch == generation { await handle(error, epoch: epoch) } }
  }

  func invalidateOverviewForReload() {
    overviewRevision += 1
    loadingRequest += 1
    loading = false
  }

  func deleteTerminal(_ id: String) async {
    guard canEditTerminal(id), let api else {
      error = APIError.offline.localizedDescription
      return
    }
    let epoch = generation
    writing = true
    defer { if epoch == generation { writing = false } }
    do {
      try await api.deleteTerminal(id: id)
      guard epoch == generation, !Task.isCancelled else { return }
      setDraft("", terminalID: id)
      attachmentDrafts.clear(terminalID: id)
      agentSettingsCache.remove(scope: connection?.scope, terminalID: id); panelWorkspaces.remove(scope: connection?.scope, terminalID: id)
      overviewRevision += 1
      loadingRequest += 1
      loading = false
      overview?.sessions.removeAll { $0.id == id }
      clearBellMarker(id)
      if terminal?.id == id { closeTerminal() }
      await reload()
    } catch { if epoch == generation { await handle(error, epoch: epoch) } }
  }

  func closeTerminal() {
    browserGeneration = UUID(); requestedConversation = nil; routeRequest += 1
    terminalController?.dispose(); terminalController = nil; terminal = nil
    browser.invalidate(); syncBrowserSession()
  }

  func setDraft(_ text: String, terminalID: String, suppressQuickInputHistory: Bool = false) {
    draftRevisions[terminalID] = UUID()
    drafts.edit(text, id: terminalID, suppressQuickInput: suppressQuickInputHistory)
    scheduleDraftSave()
  }

  func setDraftSendUnconfirmed(_ value: Bool, terminalID: String) {
    drafts.setUnconfirmed(value, id: terminalID)
    // Persist before dispatch and after acknowledgement, including a cold start during the request.
    saveDraftsNow()
  }

  func withConnection<T>(
    reportFailure: Bool = true, _ operation: (APIClient) async throws -> T
  ) async throws -> T {
    guard authenticated, let api else { throw APIError.credentialsUnavailable }
    guard foreground, !replacingTransport, health.status == .online else { throw APIError.offline }
    let epoch = generation
    do {
      let value = try await operation(api)
      guard epoch == generation, !Task.isCancelled else { throw CancellationError() }
      return value
    } catch {
      if epoch == generation, !Task.isCancelled {
        await handle(error, epoch: epoch, reportFailure: reportFailure)
      }
      throw error
    }
  }

  func setForeground(_ value: Bool) {
    guard foreground != value else { return }
    foreground = value
    ConnectionRouteResolver.setForeground(value)
    attentionRetention.setForeground(value)
    if !value { knowledgeInbox.suspend() }
    if !value {
      cancelRouteRecovery()
      saveDraftsNow()
      deviceStatus.suspend()
      subtasks.suspend()
      clearBellMarkers()
      Task { await DiagnosticStore.shared.flush() }
      resumeTask?.cancel()
      resumeTask = nil
      events?.stop()
      probeTask?.cancel()
      probeTask = nil
      overviewTask?.cancel()
      overviewTask = nil
      overviewReloadRequested = false
      terminalController?.disconnect()
    } else {
      health.status = .checking
      let epoch = generation
      resumeTask?.cancel()
      resumeTask = Task { [weak self] in
        guard let self else { return }
        await self.refresh()
        guard self.generation == epoch, self.foreground, !Task.isCancelled else { return }
        if self.health.status == .online { self.terminalController?.connect() }
      }
    }
  }

  func startEvents() {
    guard authenticated, foreground, health.status == .online, let api else { return }
    if events == nil {
      let epoch = generation
      let stream = EventStream(api: api)
      stream.onDeviceStatus = { [weak self] value in
        guard let self, self.generation == epoch, self.foreground else { return }
        self.deviceStatus.receive(value)
        if let connection = self.connection { NotificationCoordinator.shared.note(value, connection: connection) }
      }
      stream.onConnected = { [weak self] in
        guard let self, self.generation == epoch else { return }
        self.health.status = .online
        self.deviceStatus.refresh(api)
      }
      stream.onResync = { [weak self] in
        guard let self, self.generation == epoch else { return }
        self.scheduleReload()
        self.subtasks.scheduleRefresh(session: self)
      }
      stream.onEvents = { [weak self] batch, live in
        guard let self, self.generation == epoch else { return }
        if live { self.applyBellEvents(batch) }
        self.apply(batch)
      }
      stream.onFailure = { [weak self] error in
        guard let self, self.generation == epoch else { return false }
        self.deviceStatus.disconnected()
        await self.handle(error, epoch: epoch)
        guard self.generation == epoch, self.authenticated, self.foreground else { return false }
        if case APIError.invalidResponse = error { return false }
        if !(error is URLError) { await self.probe(epoch: epoch) }
        return self.health.status == .online
      }
      events = stream
    }
    events?.start()
  }

  private func apply(_ batch: [TerminalEvent]) {
    agentSettingsCache.apply(batch, scope: connection?.scope); panelWorkspaces.apply(batch, scope: connection?.scope)
    // Only the authoritative deletion event ends this route; offline/exit are not deletion.
    if let id = terminal?.id,
      batch.contains(where: {
        ($0.kind == "terminal_session_deleted" && $0.terminalSessionId == id)
          || ($0.kind == "project_deleted" && $0.payload.terminalSessionIds?.contains(id) == true)
      }) {
      closeTerminal()
    }
    if batch.contains(where: {
      $0.kind == "terminal_task_changed"
        || $0.kind == "terminal_session_deleted"
        || $0.kind == "project_deleted"
    }) {
      subtasks.scheduleRefresh(session: self)
    }
    if batch.contains(where: {
      $0.kind == "terminal_task_changed" && $0.payload.reason == "detached"
    }) {
      overviewRevision += 1
      scheduleReload()
    }
    let structural = TerminalOverviewEvents.structural
    if batch.contains(where: { structural.contains($0.kind) }) {
      overviewRevision += 1
    }
    let refresh = TerminalOverviewEvents.refresh
    if batch.contains(where: { refresh.contains($0.kind) }) {
      scheduleReload()
    }
    let updates = batch.filter {
      $0.kind == "terminal_state_changed" || $0.kind == "terminal_session_metadata_changed"
        || $0.kind == "terminal_session_done_changed"
        || $0.kind == "completion" || $0.kind == "completion_acknowledged"
    }
    if loading {
      if pendingOverviewEvents.count + updates.count > 10000 {
        // Bound memory if the Backend stalls while events keep arriving; resync after this read.
        pendingOverviewEvents.removeAll(keepingCapacity: true)
        overviewRevision += 1
      } else {
        pendingOverviewEvents.append(contentsOf: updates)
      }
    }
    if !updates.isEmpty, var value = overview {
      HomeOverviewEventPatcher.patch(updates, into: &value)
      overview = value
    }
  }

  func scheduleReload() {
    overviewReloadRequested = true
    // Events arriving during a read request one follow-up, rather than cancelling
    // the only response that can replace the previous thread's reply subtitle.
    guard overviewTask == nil, !loading, authenticated, foreground else { return }
    let epoch = generation
    overviewTask = Task { [weak self] in
      do { try await Task.sleep(nanoseconds: 50_000_000) } catch { return }
      guard let self, self.generation == epoch, !Task.isCancelled else { return }
      self.overviewReloadRequested = false
      await self.reload()
      guard self.generation == epoch, !Task.isCancelled else { return }
      self.overviewTask = nil
      if self.overviewReloadRequested { self.scheduleReload() }
    }
  }

  private func stopResources() {
    cancelRouteRecovery()
    attentionRetention.setForeground(false)
    showingDailyOverview = false; showingDevelopmentResources = false; showingScheduledTasks = false; scheduledSource = nil
    deviceStatus.suspend()
    subtasks.suspend()
    clearBellMarkers()
    acknowledgementWrites.removeAll()
    pendingOverviewEvents.removeAll()
    resumeTask?.cancel()
    resumeTask = nil
    events?.dispose()
    events = nil
    probeTask?.cancel()
    probeTask = nil
    overviewTask?.cancel()
    overviewTask = nil
    overviewReloadRequested = false
    closeTerminal()
  }
}
