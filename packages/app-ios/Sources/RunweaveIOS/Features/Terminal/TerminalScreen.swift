import Clarity
import Combine
import RunweaveBrowser
import SwiftUI

struct TerminalSubtaskScreenSnapshot: Equatable {
  let liveChildCount: Int
  let activeChildCount: Int
  let badgeTone: SubtaskBadgeTone
  let receipts: [TerminalSubtaskReceiptItem]
  let currentChildTask: TerminalTask?
}

struct TerminalScreen: View {
  @Environment(\.dismiss) private var dismiss
  @EnvironmentObject private var quickInputs: BackendQuickInputModel
  @EnvironmentObject var remoteDesktop: RemoteDesktopCoordinator
  @ObservedObject var session: AppSession
  @ObservedObject var controller: SessionController
  @ObservedObject var browser: BrowserSession
  @ObservedObject var browserPresentation: BrowserPresentationCoordinator
  let details: TerminalDetails
  let sourceIsParent: Bool
  @State private var scheduledSourceName: String?
  @State private var fileTap: TerminalFileTap?
  @State var deleting = false
  @State var showingBranchUpdates = false
  @State var showingHistory = false
  @State var showingConversation = false
  @State private var expectedConversation: TerminalConversation.Target?
  @State var showingInfo = false
  @State var showingSupervision = false
  @StateObject private var sideChat: SideChatModel
  @StateObject private var composerEditor = CommandTextEditor()
  @StateObject var codeReview: TerminalCodeReviewModel
  @StateObject var supervision: TaskSupervisionModel
  @StateObject var sessionMetrics: TerminalSessionMetricsModel
  @State var replyContext: CodexReplyContext?
  @State var showingDiagnostics = false
  @State var snapshotShare: TerminalSnapshotShare?
  @State private var shareOperation: Task<Void, Never>?
  @State var sharing = false
  @State private var shareFailure: String?
  @State var showingComposer = false
  @State private var composerViewportCovered = false
  @State var showingSubtaskList = false
  @State var activeReceiptTarget: SubtaskReceiptSheetTarget?
  @State var showingSubtaskLaunch = false
  @State private var subtaskViewportCovered = false
  @State var closingParentTarget: PendingTerminalCloseTarget?
  @AppStorage(DevicePreferences.terminalQuickActionModeKey, store: DevicePreferences.store) private var quickActionMode: TerminalQuickActionMode = .shortcuts
  @AppStorage(DevicePreferences.terminalQuickActionsVisibleKey, store: DevicePreferences.store) private var quickActionsVisible = true
  @State private var sendingInstantReply = false
  @AccessibilityFocusState private var composerTriggerFocused: Bool
  @State var browserPresentationID = UUID()
  @State private var composerPreventsDismissal = false
  @State private var stoppingCommand = false
  @State private var actionFailure: String?
  @State var tab = "Chat"
  @StateObject private var changes: ProjectChangesModel
  @StateObject private var hasAttachments: StateProjection<Bool>
  @StateObject var presentation: StateProjection<TerminalPresentationSnapshot>
  @StateObject var subtaskState: StateProjection<TerminalSubtaskScreenSnapshot>
  private let connectionScope: String?
  @AppStorage(DevicePreferences.themeKey, store: DevicePreferences.store) private var theme = "dark"

  init(session: AppSession, controller: SessionController, details: TerminalDetails, sourceIsParent: Bool = false) {
    DevicePreferences.migrateTerminalQuickActions()
    self.session = session
    self.controller = controller
    self.browser = session.browser
    self.browserPresentation = session.browserPresentation
    self.details = details
    _sideChat = StateObject(wrappedValue: SideChatModel(session: session, terminalID: details.id))
    _supervision = StateObject(wrappedValue: TaskSupervisionModel(session: session, controller: controller, terminalID: details.id))
    _codeReview = StateObject(wrappedValue: TerminalCodeReviewModel(session: session, controller: controller, terminalID: details.id))
    _sessionMetrics = StateObject(wrappedValue: TerminalSessionMetricsModel(session: session, controller: controller, terminalID: details.id))
    self.sourceIsParent = sourceIsParent
    _changes = StateObject(wrappedValue: ProjectChangesModel(session: session, terminal: details))
    let attachments = session.attachmentDrafts.record(details.id)
    _hasAttachments = StateObject(wrappedValue: StateProjection(changes: attachments.objectWillChange.eraseToAnyPublisher()) {
      !attachments.attachments.isEmpty
    })
    connectionScope = session.connection?.scope
    _presentation = StateObject(wrappedValue: terminalPresentationState(session: session, terminalID: details.id))
    let terminalID = details.id
    _subtaskState = StateObject(
      wrappedValue: StateProjection(
        changes: Publishers.Merge(session.subtasks.changes, session.home.changes).eraseToAnyPublisher()
      ) {
        Self.readSubtaskSnapshot(session: session, terminalID: terminalID)
      }
    )
  }

  private static func readSubtaskSnapshot(
    session: AppSession,
    terminalID: String
  ) -> TerminalSubtaskScreenSnapshot {
    let parentTasks = session.subtasks.tasks(forParent: terminalID)
    let liveChildren: [(TerminalTask, HomeTerminal)] = parentTasks.compactMap { task in
      guard let childID = task.terminalSessionId, let terminal = session.home.terminal(childID)
      else { return nil }
      return (task, terminal)
    }
    let receipts = session.subtasks.receiptItems(forParent: terminalID)
    let activeCount = liveChildren.filter { $0.0.isRunning(terminal: $0.1) }.count
    let hasFailure = liveChildren.contains { session.subtasks.hasUndismissedFailedReceipt(for: $0.0) }
      || receipts.contains(where: \.isFailed)
    let hasNeedsDecision = liveChildren.contains {
      $0.0.latestDispatch?.sourceDelivery?.receipt?.needsDecision == true
    }
    let hasManual = receipts.contains(where: \.isManualOnly)
    let hasPending = receipts.contains(where: \.isPending)
    let tone: SubtaskBadgeTone
    if hasFailure {
      tone = .failure
    } else if hasNeedsDecision || hasManual {
      tone = .warning
    } else if hasPending {
      tone = .pending
    } else if activeCount > 0 {
      tone = .active
    } else {
      tone = .idle
    }
    return TerminalSubtaskScreenSnapshot(
      liveChildCount: liveChildren.count,
      activeChildCount: activeCount,
      badgeTone: tone,
      receipts: receipts,
      currentChildTask: session.subtasks.task(forChildSession: terminalID)
    )
  }

  private var canReadChanges: Bool {
    session.foreground && session.authenticated && session.health.status == .online
  }

  var currentTerminal: HomeTerminal? {
    guard session.connection?.scope == connectionScope else { return nil }
    return session.home.terminal(details.id)
  }
  private var isActiveBrowserHost: Bool {
    browserPresentation.activeHostID == browserPresentationID
  }
  private var subtaskOverlayCovered: Bool {
    showingSubtaskList || activeReceiptTarget != nil || showingSubtaskLaunch || closingParentTarget != nil
  }
  private var presentationCovered: Bool {
    showingConversation || showingComposer || browser.state == .presented || fileTap != nil
      || sideChat.visible || showingBranchUpdates || showingHistory || codeReview.isPresentingSheet
      || showingInfo || showingSupervision || sessionMetrics.isPresentingSheet
      || showingDiagnostics || replyContext != nil || snapshotShare != nil
      || subtaskViewportCovered || subtaskOverlayCovered
  }
  private func resumePresentation() {
    let active = !presentationCovered && session.foreground
      && session.terminalController === controller && session.terminal?.id == details.id
    presentation.setActive(active); hasAttachments.setActive(active)
    controller.setViewportActive(active)
  }
  private var projectID: String { presentation.value.projectID ?? details.projectId }
  private var canReportCompletionViewed: Bool {
    session.foreground && session.canWrite && session.terminal?.id == details.id
      && controller.canSend && controller.scrollPositionKnown && !controller.scrolledBack && tab == "Chat"
      && !showingBranchUpdates && !sideChat.visible && browser.state != .presented && !showingHistory && !showingConversation
      && !codeReview.isPresentingSheet && !showingInfo && !showingSupervision && !sessionMetrics.isPresentingSheet
      && !showingDiagnostics && !showingComposer && fileTap == nil
      && replyContext == nil && snapshotShare == nil && !deleting
      && !subtaskViewportCovered && !subtaskOverlayCovered
  }
  private var metricsActive: Bool {
    session.foreground && session.authenticated && session.health.status == .online
      && session.terminal?.id == details.id && session.terminalController === controller
      && !showingConversation && !showingComposer && !sideChat.visible
      && browser.state != .presented && !sessionMetrics.showingHandoff
  }
  private var completionViewKey: String {
    "\(details.id):\(presentation.value.completionRevision ?? 0):\(canReportCompletionViewed)"
  }

  var title: String {
    if let title = presentation.value.title { return title }
    if let alias = details.alias, !alias.isEmpty { return alias }
    let command: String?
    if let metadata = controller.metadata {
      command = metadata.activeCommand
    } else {
      command = details.activeCommand
    }
    return command ?? (details.command as NSString).lastPathComponent
  }
  var cwd: String { controller.metadata?.cwd ?? presentation.value.cwd ?? details.cwd }
  var status: String {
    if session.health.status == .offline { return "电脑离线" }
    if controller.runtimeStatus == "exited" { return "已退出" }
    return controller.connectionStatus
  }

  var projectName: String {
    presentation.value.projectName ?? (cwd as NSString).lastPathComponent
  }

  var body: some View {
    VStack(spacing: 0) {
      if let error = session.error {
        Text(error).font(.caption).foregroundColor(.red).padding(.horizontal)
      }
      if let source = details.source {
        TerminalSourceBanner(
          session: session,
          source: source,
          sourceIsParent: sourceIsParent,
          scheduledSourceName: scheduledSourceName,
          childTask: subtaskState.value.currentChildTask,
          dismiss: dismiss
        )
      }
      tabs
      TerminalSessionMetricsHost(
        model: sessionMetrics, session: session, controller: controller,
        terminalID: details.id, title: title, snapshot: presentation.value, active: metricsActive,
        onDismissSheet: resumePresentation)
      TerminalMonitoringStrips(codeReview: codeReview, supervision: supervision, session: session,
        controller: controller, terminalID: details.id, projectID: projectID,
        subtaskReceipts: subtaskState.value.receipts,
        onOpenSubtaskReceipt: { target in
          controller.surface.view.window?.endEditing(true)
          activeReceiptTarget = target
        },
        showingSupervision: $showingSupervision,
        onDismissReviewSheet: resumePresentation)
      ZStack {
        chat.opacity(tab == "Chat" ? 1 : 0).allowsHitTesting(tab == "Chat").accessibilityHidden(
          tab != "Chat")
        ChangesView(
          session: session, projectID: projectID, active: tab == "Changes",
          model: changes
        )
        .id(projectID).opacity(tab == "Changes" ? 1 : 0).allowsHitTesting(tab == "Changes").accessibilityHidden(
          tab != "Changes")
        FilesView(
          session: session, projectID: projectID, active: tab == "Files", model: changes
        ).id(projectID).opacity(tab == "Files" ? 1 : 0).allowsHitTesting(tab == "Files").accessibilityHidden(
          tab != "Files")
        TerminalQuickCommandsView(
          session: session, controller: controller, projectId: projectID,
          projectLabel: quickCommandProjectLabel, active: tab == "Commands",
          send: sendQuickCommand, insert: insertQuickCommand, onOpenTerminal: { tab = "Chat" }
        ).opacity(tab == "Commands" ? 1 : 0).allowsHitTesting(tab == "Commands")
          .accessibilityHidden(tab != "Commands")
      }
    }
    // A search keyboard inside the composer sheet must not resize the terminal behind it.
    .ignoresSafeArea(.keyboard, edges: .bottom)
    .background(TerminalAppearance.background.ignoresSafeArea())
    .tint(TerminalAppearance.accent)
    .modifier(TerminalNavigationBackground())
    .onChange(of: session.requestedConversation) { target in
      guard let target, target.terminalSessionId == details.id else { return }
      expectedConversation = target; session.requestedConversation = nil; showingConversation = true
    }
    .onAppear {
      resumePresentation()
      subtaskState.setActive(true)
      if !session.subtasks.hasLoaded {
        session.subtasks.scheduleRefresh(session: session, immediate: true)
      }
      if let target = session.requestedConversation, target.terminalSessionId == details.id {
        expectedConversation = target; session.requestedConversation = nil; showingConversation = true
      }
      if session.terminalQuestions.consumeOpen(terminalID: details.id) {
        openReplyAssistant()
      }
      controller.applyTheme(dark: theme != "light")
      connectBrowserIntents()
      controller.openFileRequested = { tap in
        guard session.terminalController === controller, session.terminal?.id == details.id else { return }
        fileTap = tap
      }
    }
    .task(id: completionViewKey) {
      guard canReportCompletionViewed, let revision = currentTerminal?.completionRevision, revision > 0,
        let api = session.api else { return }
      do {
        try await Task.sleep(nanoseconds: 1_000_000_000)
        try Task.checkCancellation()
        try await api.reportCompletionViewed(id: details.id, revision: revision)
      } catch { /* A missing view receipt must not suppress the reminder. */ }
    }
    .onChange(of: theme) { controller.applyTheme(dark: $0 != "light") }
    .onChange(of: presentationCovered) { _ in resumePresentation() }
    .onChange(of: session.foreground) { _ in resumePresentation() }
    .task(id: "\(canReadChanges):\(projectID)") {
      changes.selectProject(projectID)
      if canReadChanges { await changes.refresh() }
      else { changes.cancel() }
    }
    .onChange(of: controller.connectionStatus) { status in
      if status == "已连接" { Task { await changes.refresh() } }
    }
    .onDisappear {
      presentation.setActive(false)
      hasAttachments.setActive(false)
      subtaskState.setActive(false)
      if !sideChat.visible { sideChat.suspend() }
      supervision.suspend()
      sessionMetrics.suspend()
      shareOperation?.cancel()
      controller.openFileRequested = nil
      changes.cancel()
      if browser.state != .presented {
        browserPresentation.deactivate(
          id: browserPresentationID,
          browser: browser,
          source: session.activeBrowserSource
        )
      }
    }
    .task(id: details.source?.scheduledTask?.taskId) {
      guard let source = details.source?.scheduledTask else { return }
      do {
        let task = try await session.withConnection(reportFailure: false) { try await ScheduledTasksService(api: $0).task(source.taskId) }
        try Task.checkCancellation()
        scheduledSourceName = task.config.name
      } catch {}
    }
    .task(id: "\(session.generation):\(session.foreground):\(session.authenticated):\(session.health.status):\(browser.state == .presented)") {
      if supervision.canRead && browser.state != .presented { await supervision.poll() }
      else { supervision.suspend() }
    }
    .task(id: "side-chat:\(session.generation):\(session.foreground):\(session.authenticated):\(session.health.status)") {
      if sideChat.canRead { sideChat.startPolling() } else { sideChat.suspend() }
    }
    .task(id: "agent-settings:\(session.generation):\(session.foreground):\(session.authenticated):\(session.health.status):\(details.id):\(presentation.value.state?.state ?? ""):\(presentation.value.state?.agent ?? "")") {
      guard session.foreground, session.authenticated, session.health.status == .online,
        presentation.value.state?.state != "shell_idle" else { return }
      _ = try? await session.agentSettingsCache.refresh(session: session, terminalID: details.id)
    }
    .fullScreenCover(isPresented: $sideChat.visible, onDismiss: resumePresentation) {
      SideChatView(model: sideChat, session: session, title: title, terminalID: details.id)
        .mobileAnalyticsScreen(.sideChat)
    }
    .navigationTitle(title)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar { terminalToolbar }
    .overlay(alignment: .top) {
      if isActiveBrowserHost, let status = browser.dataStatus {
        HStack(spacing: 12) {
          if browser.openingTarget != nil { ProgressView() }
          VStack(alignment: .leading, spacing: 3) {
            Text(status).font(.subheadline)
            if let target = browser.openingTarget {
              Text(URLComponents(string: target)?.host ?? target)
                .font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
          }
          Spacer(minLength: 0)
        }
        .padding(14).background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .padding(.horizontal, 16).padding(.top, 8)
        .allowsHitTesting(false).accessibilityIdentifier("browser-data-status")
      }
    }
    .fullScreenCover(isPresented: Binding(
      get: { isActiveBrowserHost && browser.state == .presented },
      set: { if !$0 && isActiveBrowserHost { browser.collapse() } }
    ), onDismiss: resumePresentation) { BrowserScreen(browser: browser).clarityMask().mobileAnalyticsScreen(.browser) }
    .modifier(BrowserPromptPresenter(browser: browser, active: isActiveBrowserHost && browser.state != .presented))
    .sheet(item: $fileTap, onDismiss: resumePresentation) { tap in
      TerminalFilePreview(session: session, terminalID: details.id, projectID: projectID,
        source: .terminal(tap), close: { fileTap = nil }, model: changes)
        .clarityMask().mobileAnalyticsScreen(.filePreview)
    }
    .sheet(isPresented: $showingHistory, onDismiss: resumePresentation) { HistoryView(session: session, terminalID: details.id).mobileAnalyticsScreen(.history) }
    .background {
      ConversationReaderPresentation(
        session: session, controller: controller, terminalID: details.id, projectID: projectID,
        changes: changes, title: title,
        expectedTarget: expectedConversation, isPresented: $showingConversation,
        onDismiss: { resumePresentation(); connectBrowserIntents(); sessionMetrics.refreshOnOpen() })
    }
    .sheet(item: $replyContext, onDismiss: resumePresentation) { context in
      CodexReplyAssistant(session: session, controller: controller, questions: session.terminalQuestions,
        terminalID: details.id,
        context: context, returnToTerminal: {
          guard session.generation == context.generation,
            session.terminal?.id == details.id, session.terminalController === controller,
            currentTerminal?.conversationKey == context.conversationKey,
            (session.terminalQuestions.response?.capability == "available"
              || (currentTerminal?.conversationRevision == context.conversationRevision
                && currentTerminal?.conversationPreview?.turnId == context.turnID)) else { return }
          replyContext = nil
          tab = "Chat"
          controller.returnToBottom()
        }).clarityMask()
    }
    .sheet(isPresented: $showingSupervision, onDismiss: resumePresentation) {
      TaskSupervisionSheet(session: session, model: supervision, terminalTitle: title)
    }
    .sheet(isPresented: $showingInfo, onDismiss: resumePresentation) { TerminalInfoView(terminalID: details.id).mobileAnalyticsScreen(.terminalInfo) }
    .sheet(isPresented: $showingDiagnostics, onDismiss: resumePresentation) { DiagnosticsView(session: session).mobileAnalyticsScreen(.diagnostics) }
    .sheet(item: $snapshotShare, onDismiss: resumePresentation) { TerminalSnapshotShareSheet(url: $0.url).mobileAnalyticsScreen(.share) }
    .onChange(of: session.generation) { _ in
      shareOperation?.cancel()
      snapshotShare = nil
      shareFailure = nil
      replyContext = nil
      if !sideChat.current { sideChat.visible = false }
      sideChat.suspend()
    }
    .onChange(of: session.browserSource) { _ in showingConversation = false }
    .alert("分享失败", isPresented: Binding(
      get: { shareFailure != nil }, set: { if !$0 { shareFailure = nil } }
    )) {
      Button("好", role: .cancel) { shareFailure = nil }
    } message: { Text(shareFailure ?? "") }
    .background {
      TerminalComposerPresentation(
        session: session, controller: controller, terminalID: details.id,
        editor: composerEditor,
        isPresented: $showingComposer, preventsDismissal: $composerPreventsDismissal,
        showingInstantReplies: Binding(
          get: { quickActionsVisible && quickActionMode == .replies },
          set: { visible in
            if visible { quickActionMode = .replies }
            quickActionsVisible = visible
          }),
        shortcutsInitiallyVisible: quickActionsVisible && quickActionMode == .shortcuts,
        sideChatAvailable: sideChat.capabilities != nil,
        sideChat: sideChat,
        onSideChat: { Task { await sideChat.open() } },
        onDismiss: {
          resumePresentation()
          composerViewportCovered = false
          composerTriggerFocused = true
        })
    }
    .background {
      TerminalSubtaskSheetsHost(
        session: session,
        controller: controller,
        terminalID: details.id,
        projectID: projectID,
        cwd: cwd,
        showingList: $showingSubtaskList,
        activeReceiptTarget: $activeReceiptTarget,
        showingLaunch: $showingSubtaskLaunch,
        closingParentTarget: $closingParentTarget,
        onDismissStandard: resumePresentation,
        onDismissLaunch: {
          subtaskViewportCovered = false
          resumePresentation()
        }
      )
    }
    .confirmationDialog("删除终端？", isPresented: $deleting, titleVisibility: .visible) {
      Button("删除", role: .destructive) {
        Task { @MainActor in
          do {
            let outcome = try await session.closeTerminalWithSubtasks(
              id: details.id,
              action: "unbind",
              expectedChildren: []
            )
            if case .childrenChanged(let latestChildren) = outcome {
              controller.surface.view.window?.endEditing(true)
              closingParentTarget = PendingTerminalCloseTarget(
                terminalSessionId: details.id,
                title: title,
                children: latestChildren,
                changeNotice: "检测到父终端名下新增了子任务，请核对最新清单后再选择处置方式。"
              )
            }
          } catch {
            if !(error is CancellationError) {
              session.error = displayError(error)
            }
          }
        }
      }
      Button("取消", role: .cancel) {}
    } message: {
      Text("删除后将结束该远端终端会话及其活跃旁聊，旁聊记录保留。")
    }
    .mobileAnalyticsScreen(tab == "Commands" ? .quickCommands : tab == "Files" ? .terminalFiles : tab == "Changes" ? .terminalChanges : .terminalChat)
  }

  func shareSnapshot() {
    guard session.canWrite, !sharing, session.terminalController === controller else { return }
    sharing = true
    shareFailure = nil
    let epoch = session.generation
    shareOperation = Task { @MainActor in
      defer { sharing = false }
      do {
        let result = try await session.withConnection(reportFailure: false) {
          try await $0.createTerminalSnapshotShare(id: details.id)
        }
        guard !Task.isCancelled, session.generation == epoch,
          session.terminalController === controller, session.terminal?.id == details.id else { return }
        snapshotShare = result
      } catch {
        guard !Task.isCancelled, !(error is CancellationError), session.generation == epoch,
          session.terminalController === controller else { return }
        shareFailure = displayError(error)
      }
    }
  }

  private var tabs: some View {
    HStack(spacing: 20) {
      ForEach(["Chat", "Changes", "Files", "Commands"], id: \.self) { value in tabButton(value) }
      Spacer(minLength: 0)
    }
    .buttonStyle(.plain).padding(.horizontal, 16)
    .overlay(alignment: .bottom) {
      Rectangle().fill(TerminalAppearance.border).frame(height: 0.5)
    }
  }

  private func tabButton(_ value: String) -> some View {
    Button {
      controller.surface.view.window?.endEditing(true)
      tab = value
    } label: {
      HStack(spacing: 5) {
        Text(value == "Chat" ? "终端" : value == "Changes" ? "变更" : value == "Files" ? "文件" : "快捷指令")
        if value == "Changes" {
          Text(changes.count.map(String.init) ?? "0").font(.caption2)
            .padding(.horizontal, 5).padding(.vertical, 2)
            .background(TerminalAppearance.panel).cornerRadius(5)
            .opacity(changes.count == nil ? 0 : 1)
            .accessibilityHidden(changes.count == nil)
            .accessibilityIdentifier("terminal-changes-count")
        }
      }
      .font(.subheadline.weight(tab == value ? .semibold : .regular))
      .foregroundColor(tab == value ? Color.primary : Color.secondary)
      .frame(minHeight: 44)
      .overlay(alignment: .bottom) {
        if tab == value { Rectangle().fill(TerminalAppearance.accent).frame(height: 2) }
      }
    }
    .accessibilityAddTraits(tab == value ? .isSelected : [])
    .accessibilityIdentifier("terminal-tab-\(value)")
  }

  private var chat: some View {
    VStack(spacing: 0) {
      if session.health.status == .offline { Text("本地电脑暂时不可用").foregroundColor(.orange) }
      if let failure = actionFailure ?? controller.failure {
        Text(failure).font(.caption).foregroundColor(.red)
      }
      if let notice = controller.notice { Text(notice).font(.caption).foregroundColor(.orange) }
      TerminalHostView(
        surface: controller.surface,
        localHistory: controller.localHistory,
        covered: composerViewportCovered || subtaskViewportCovered || subtaskOverlayCovered
          || sideChat.visible || showingConversation
      ).frame(minHeight: 24)
        .padding(.horizontal, 12).padding(.top, 8)
        .ignoresSafeArea(.container, edges: .bottom)
    }
    .overlay(alignment: .bottom) {
      terminalDock
        .frame(maxHeight: .infinity, alignment: .bottom)
        .ignoresSafeArea(.container, edges: quickActionsVisible ? .bottom : [])
    }
  }

  private var hasComposerDraft: Bool {
    let text = presentation.value.draft.text
    return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || hasAttachments.value
  }

  private var terminalDock: some View {
    VStack(spacing: 0) {
      if let failure = sideChat.failure, !sideChat.visible {
        Text(failure).font(.caption).foregroundColor(.red).frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 16)
      }
      HStack(spacing: 0) {
        TerminalReadingButtons(sideChat: sideChat, expectedTarget: $expectedConversation, isPresented: $showingConversation)
        if presentation.value.state?.state == "agent_running" {
          TerminalStopButton(stopping: stoppingCommand, canWrite: session.canWrite, stop: stopActiveCommand)
        }
        TerminalComposerButton(hasDraft: hasComposerDraft,
          unconfirmedInput: presentation.value.draft.unconfirmedInput, open: openComposer)
          .accessibilityFocused($composerTriggerFocused)
        TerminalNextCompletionButton(session: session)
        if !quickActionsVisible {
          TerminalQuickActionsExpandButton(mode: quickActionMode) { quickActionsVisible = true }
        }
      }
      .font(.system(size: 20, weight: .medium))
      .foregroundColor(TerminalAppearance.accent)
      .padding(4).terminalGlass(in: Capsule())
      .frame(maxWidth: .infinity)
      .modifier(TerminalReturnToBottomOverlay(controller: controller, canWrite: session.canWrite))
      .padding(.horizontal, 16)
      if quickActionsVisible {
        TerminalQuickActionBar(mode: $quickActionMode, visible: $quickActionsVisible,
          enabled: quickActionsEnabled, sending: sendingInstantReply,
          sendShortcut: { if quickActionsEnabled { controller.sendRaw($0) } }, sendReply: sendInstantReply)
          .background(TerminalAppearance.background)
      }
    }
    .frame(maxWidth: .infinity)
    .buttonStyle(.plain)
    .padding(.vertical, quickActionsVisible ? 0 : 8)
  }

  private var quickActionsEnabled: Bool {
    session.terminal?.id == details.id && session.terminalController === controller
      && session.canWrite && controller.canSend && !sendingInstantReply && !stoppingCommand
  }

  private func openComposer() {
    actionFailure = nil
    composerPreventsDismissal = false
    // Full-screen content can receive transient safe-area sizes until UIKit finishes dismissing.
    composerViewportCovered = true
    showingComposer = true
  }

  func openSubtaskLaunch() {
    controller.surface.view.window?.endEditing(true)
    // Reserve PTY size before the form sheet and software keyboard animate in.
    subtaskViewportCovered = true
    showingSubtaskLaunch = true
  }

  func requestDeleteCurrentTerminal() {
    Task { @MainActor in
      let children = await session.prepareCloseChildren(forParent: details.id)
      if children.isEmpty {
        deleting = true
      } else {
        controller.surface.view.window?.endEditing(true)
        closingParentTarget = PendingTerminalCloseTarget(
          terminalSessionId: details.id,
          title: title,
          children: children,
          changeNotice: nil
        )
      }
    }
  }

  func openReplyAssistant() {
    guard replyContext == nil, session.terminal?.id == details.id,
      session.terminalController === controller else { return }
    let preview = currentTerminal?.conversationPreview
    replyContext = CodexReplyContext(generation: session.generation,
      conversationKey: currentTerminal?.conversationKey,
      conversationRevision: currentTerminal?.conversationRevision,
      agentText: preview?.available == true && preview?.provider == "codex" ? preview?.agentText : nil,
      turnID: preview?.turnId)
  }

  private var quickCommandProjectLabel: String {
    let label = scheduledProjectLabel(projectID, session: session)
    return projectID.hasPrefix("wt:") ? label : label + " / 主项目"
  }

  private func sendQuickCommand(_ item: BackendQuickInput) async throws {
    guard session.terminal?.id == details.id, session.terminalController === controller else { throw CancellationError() }
    let epoch = session.generation
    let agent = currentTerminal?.terminalState.agent
    let isSlash = item.data.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
    let mode = agent == "codex" && isSlash ? "codex_slash_command" : "line"
    try await session.sendInstantReply(item.data, terminalID: details.id, controller: controller, mode: mode)
    guard session.generation == epoch, session.terminal?.id == details.id,
      session.terminalController === controller else { throw CancellationError() }
    tab = "Chat"
  }

  private func insertQuickCommand(_ item: BackendQuickInput) {
    guard session.canWrite, session.terminal?.id == details.id,
      session.terminalController === controller else { return }
    let previous = session.terminalDrafts[details.id] ?? ""
    session.setDraft(previous + (previous.isEmpty || previous.hasSuffix("\n") ? "" : "\n") + item.data,
      terminalID: details.id, suppressQuickInputHistory: true)
    Task { await quickInputs.markUsed(session, id: item.id) }
    tab = "Chat"
    openComposer()
  }

  private func stopActiveCommand() {
    actionFailure = nil
    stoppingCommand = true
    session.recordUserAction("composer.stop", terminalID: details.id)
    Task {
      defer { stoppingCommand = false }
      do {
        try await session.stopCommand(details.id)
      } catch {
        if !(error is CancellationError) { actionFailure = displayError(error) }
      }
    }
  }

  private func sendInstantReply(_ text: String) {
    guard session.terminal?.id == details.id, session.terminalController === controller,
      session.canWrite, controller.canSend, !sendingInstantReply, !stoppingCommand else { return }
    // Reserve synchronously so a second tap cannot enqueue another Task before inputBusy changes.
    sendingInstantReply = true
    actionFailure = nil
    let epoch = session.generation
    session.recordUserAction("instant-reply.send", terminalID: details.id)
    Task { @MainActor in
      defer { sendingInstantReply = false }
      do {
        try await session.sendInstantReply(text, terminalID: details.id, controller: controller)
      } catch {
        guard !(error is CancellationError), session.generation == epoch,
          session.terminalController === controller, session.terminal?.id == details.id else { return }
        actionFailure = "一键回复发送未确认，请先核对终端结果；不会自动重发。\n" + displayError(error)
      }
    }
  }

}

private struct TerminalSubtaskSheetsHost: View {
  @ObservedObject var session: AppSession
  let controller: SessionController
  let terminalID: String
  let projectID: String
  let cwd: String
  @Binding var showingList: Bool
  @Binding var activeReceiptTarget: SubtaskReceiptSheetTarget?
  @Binding var showingLaunch: Bool
  @Binding var closingParentTarget: PendingTerminalCloseTarget?
  let onDismissStandard: () -> Void
  let onDismissLaunch: () -> Void

  var body: some View {
    Color.clear
      .sheet(isPresented: $showingList, onDismiss: onDismissStandard) {
        TerminalSubtaskListSheet(session: session, parentTerminalID: terminalID) { target in
          controller.surface.view.window?.endEditing(true)
          activeReceiptTarget = target
        }
      }
      .background {
        Color.clear.sheet(item: $activeReceiptTarget, onDismiss: onDismissStandard) { target in
          TerminalSubtaskReceiptSheet(session: session, target: target)
        }
      }
      .background {
        Color.clear.sheet(isPresented: $showingLaunch, onDismiss: onDismissLaunch) {
          TerminalSubtaskLaunchSheet(
            session: session,
            parentTerminalID: terminalID,
            projectID: projectID,
            cwd: cwd
          )
        }
      }
      .background {
        Color.clear.sheet(item: $closingParentTarget, onDismiss: onDismissStandard) { target in
          TerminalSubtaskCloseSheet(session: session, target: target)
        }
      }
  }
}
