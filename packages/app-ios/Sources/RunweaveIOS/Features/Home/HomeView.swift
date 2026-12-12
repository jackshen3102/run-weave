import Clarity
import SwiftUI

struct HomeView: View {
  @ObservedObject var session: AppSession
  let manageConnections: () -> Void
  @ObservedObject private var attentionRetention: AttentionRetentionStore
  @EnvironmentObject private var remoteDesktop: RemoteDesktopCoordinator
  @StateObject private var branchStatuses = HomeBranchStatusModel()
  @StateObject private var state: HomeViewState
  private struct BranchUpdatesTarget: Identifiable {
    let id: String
    let cwd: String
    let title: String
  }
  @State private var branchUpdatesTarget: BranchUpdatesTarget?
  @State private var query = ""
  @State private var expanded = Set<String>()
  @State private var newProject = false
  @State private var newTerminalProject: TerminalProject?
  @State private var deleting: HomeTerminal?
  @State private var closingParentTarget: PendingTerminalCloseTarget?
  @State private var showingDiagnostics = false
  @State private var showingScreenRecording = false
  @State private var showingKnowledgeInbox = false
  @State private var showingSessionSearch = false
  @State private var screenConversation: (target: TerminalConversation.Target, generation: Int)?
  @State private var renaming: HomeTerminal?
  @State private var moving: HomeTerminal?
  @State private var initializedGeneration: Int?
  @State private var visibleConversationCounts: [String: Int] = [:]
  @State private var confirmingLogout = false
  @State private var refreshTrigger = 0

  init(session: AppSession, manageConnections: @escaping () -> Void = {}) {
    self.session = session
    self.manageConnections = manageConnections
    self.attentionRetention = session.attentionRetention
    _state = StateObject(wrappedValue: HomeViewState(session: session))
  }

  var groups: [HomeGroup] {
    HomeSubtaskGrouping.projectGroups(overview: session.overview, query: query, store: session.subtasks)
  }

  private var searching: Bool { !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  private var attentionSlots: [String: AttentionSlot] {
    Dictionary((session.attentionSnapshot?.slots ?? []).map {
      ($0.terminalSessionId, $0)
    }, uniquingKeysWith: { first, _ in first })
  }
  private var attentionEntries: [HomeAttentionEntry] {
    HomeSubtaskGrouping.attentionEntries(
      groups: groups,
      allSessions: session.overview?.sessions ?? [],
      orderedIDs: attentionRetention.orderedIDs,
      attentionSlots: attentionSlots,
      retainedUntil: attentionRetention.retainedUntil,
      online: session.health.status == .online,
      store: session.subtasks
    )
  }
  private var attention: [HomeTerminal] { attentionEntries.map(\.terminal) }

  private func initializeExpansion() {
    guard session.overview != nil, initializedGeneration != session.generation else { return }
    expanded = Set((session.overview?.groups(matching: "") ?? []).prefix(4).map(\.id))
    initializedGeneration = session.generation
  }

  private func requestDeleteTerminal(_ terminal: HomeTerminal) {
    Task { @MainActor in
      let children = await session.prepareCloseChildren(forParent: terminal.id)
      if children.isEmpty {
        deleting = terminal
      } else {
        closingParentTarget = PendingTerminalCloseTarget(
          terminalSessionId: terminal.id,
          title: terminal.title,
          children: children,
          changeNotice: nil
        )
      }
    }
  }

  private func row(
    _ terminal: HomeTerminal,
    projectName: String? = nil,
    inAttentionSection: Bool = false,
    parentSubtaskBadge: HomeParentSubtaskBadge? = nil,
    isIndentedChild: Bool = false,
    childTask: TerminalTask? = nil,
    parentSourceTitle: String? = nil,
    pendingReceiptCount: Int = 0,
    manualReceiptCount: Int = 0
  ) -> some View {
    let record = session.home.record(terminal.id)
    let parentID = terminal.id
    return HomeTerminalRow(session: session, terminal: terminal, projectName: projectName,
      inAttentionSection: inAttentionSection,
      attentionSlot: attentionSlots[terminal.id],
      branchStatus: projectName == nil ? nil : branchStatuses.status(for: terminal, generation: session.generation, online: session.health.status == .online),
      parentSubtaskBadge: parentSubtaskBadge,
      toggleSubtasksExpanded: parentSubtaskBadge == nil ? nil : {
        session.subtasks.toggleParentExpanded(parentID)
      },
      isIndentedChild: isIndentedChild,
      childTask: childTask,
      parentSourceTitle: parentSourceTitle,
      pendingReceiptCount: pendingReceiptCount,
      manualReceiptCount: manualReceiptCount,
      showBranchUpdates: {
        guard let value = record.snapshot.terminal else { return }
        branchUpdatesTarget = BranchUpdatesTarget(id: value.id, cwd: value.cwd, title: value.title)
      },
      rename: { renaming = record.snapshot.terminal }, move: { moving = record.snapshot.terminal },
      delete: {
        guard let value = record.snapshot.terminal else { return }
        requestDeleteTerminal(value)
      })
      .equatable()
      .id(ObjectIdentifier(record))
      .onAppear { visibleConversationCounts[terminal.id, default: 0] += 1 }
      .onDisappear {
        let count = visibleConversationCounts[terminal.id, default: 0] - 1
        if count > 0 { visibleConversationCounts[terminal.id] = count }
        else { visibleConversationCounts.removeValue(forKey: terminal.id) }
      }
  }

  private var branchRefreshKey: [String] {
    [String(session.generation), String(session.foreground), String(session.authenticated),
      session.health.status.rawValue, session.terminal?.id ?? ""]
      + attention.map { "\($0.id):\($0.cwd)" }.sorted()
  }

  private var conversationRefreshKey: [String] {
    [String(session.generation), String(session.foreground), String(session.authenticated),
      session.health.status.rawValue, session.terminal?.id ?? ""]
      + (session.overview?.sessions.map { "\($0.id):\($0.conversationKey ?? ""):\($0.terminalState.state)" }.sorted() ?? [])
      + visibleConversationCounts.keys.sorted()
  }

  private func refreshHome() async {
    await session.refresh()
    await session.refreshAttention()
    await session.subtasks.refreshNow(session: session)
    await branchStatuses.refresh(session: session, terminals: attention, force: true)
  }

  var body: some View {
    List {
      if session.replacingTransport {
        Section { ProgressView("正在恢复连接…") }
      }
      if session.health.status == .offline {
        Section { Text("本地电脑暂时不可用，列表会保留最近一次加载的数据。").foregroundColor(.orange) }
      } else if let error = session.error {
        Section { Text(error).foregroundColor(.red) }
      }
      if session.loading && session.overview == nil { ProgressView() }
      if !session.loading, session.overview != nil, searching, groups.isEmpty {
        Text("没有找到匹配的项目或终端")
      } else if !session.loading, session.overview?.projects.isEmpty == true { Text("暂无项目") }
      if !attentionEntries.isEmpty {
        Section("关注") {
          ForEach(attentionEntries) { entry in
            row(
              entry.terminal,
              projectName: session.overview?.projects.first {
                $0.id == HomeOverview.parentProjectID(entry.terminal.projectId)
              }?.name,
              inAttentionSection: true,
              childTask: entry.childTask,
              parentSourceTitle: entry.parentSourceTitle,
              pendingReceiptCount: entry.pendingReceiptCount,
              manualReceiptCount: entry.manualReceiptCount
            )
          }
        }
      }
      ForEach(groups) { group in
        Section {
          if searching || expanded.contains(group.id) {
            let projectRows = HomeSubtaskGrouping.projectRows(
              in: group,
              store: session.subtasks,
              searching: searching
            )
            if projectRows.isEmpty { Text("暂无终端").foregroundColor(.secondary) }
            ForEach(projectRows) { item in
              row(
                item.terminal,
                parentSubtaskBadge: item.parentBadge,
                isIndentedChild: item.isIndentedChild,
                childTask: item.childTask,
                pendingReceiptCount: item.pendingReceiptCount,
                manualReceiptCount: item.manualReceiptCount
              )
            }
          }
        } header: {
          HStack(spacing: 4) {
            Button {
              guard !searching else { return }
              if expanded.contains(group.id) {
                expanded.remove(group.id)
              } else {
                expanded.insert(group.id)
              }
            } label: {
              HStack(spacing: 6) {
                if !searching {
                  Image(systemName: expanded.contains(group.id) ? "chevron.down" : "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(.secondary)
                }
                VStack(alignment: .leading, spacing: 2) {
                  Text(group.project.name).foregroundColor(.primary)
                  if let path = group.project.path, !path.isEmpty {
                    Text(path).font(.caption2).foregroundColor(.secondary).lineLimit(1).truncationMode(.middle)
                  }
                }
                Spacer(minLength: 4)
                TerminalGroupStatus(terminals: group.sessions, bells: session.bellMarkers)
                Text(searching ? "\(group.sessions.count)/\(group.terminalCount)" : "\(group.terminalCount)")
                  .font(.caption.monospacedDigit()).foregroundColor(.secondary)
              }
              .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(searching ? group.project.name : "展开或收起 \(group.project.name)")
            Button {
              newTerminalProject = group.project
            } label: {
              Image(systemName: "plus")
                .font(.subheadline.weight(.semibold))
                .frame(width: 36, height: 36)
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("在 \(group.project.name) 创建终端").disabled(!session.canWrite)
          }.textCase(nil)
        }
      }
    }
    .background {
      NavigationLink(isActive: $showingKnowledgeInbox) {
        KnowledgeInboxList(session: session, model: session.knowledgeInbox)
          .id(session.generation)
      } label: { EmptyView() }.hidden()
    }
    .background {
      NavigationLink(isActive: $showingSessionSearch) {
        SessionSearchView(session: session).id(session.generation)
      } label: { EmptyView() }.hidden()
    }
    .background {
      NavigationLink(isActive: $session.showingDailyOverview) {
        DailyOverviewView(session: session, manageConnections: manageConnections)
          .id(session.connectionIdentityKey)
      } label: { EmptyView() }.hidden()
    }
    .searchable(text: $query, prompt: "Search projects and terminals")
    .refreshable { await refreshHome() }
    .task(id: conversationRefreshKey) {
      guard session.foreground, session.authenticated, session.health.status == .online,
        session.terminal == nil else { return }
      while !Task.isCancelled {
        await session.refreshHomeConversationPreviews(ids: session.overview?.sessions.compactMap {
          $0.conversationKey == nil || visibleConversationCounts[$0.id] == nil ? nil : $0.id
        } ?? [])
        do { try await Task.sleep(nanoseconds: 5_000_000_000) }
        catch { return }
      }
    }
    .task(id: branchRefreshKey) {
      guard session.foreground, session.authenticated, session.health.status == .online,
        session.terminal == nil else { return }
      var recheck = true
      while !Task.isCancelled {
        await branchStatuses.refresh(session: session, terminals: attention, recheck: recheck)
        recheck = false
        do { try await Task.sleep(nanoseconds: 30_000_000_000) }
        catch { return }
      }
    }
    .task(id: "attention:\(session.generation):\(session.foreground):\(session.authenticated):\(session.health.status.rawValue):\(session.terminal?.id ?? "")") {
      guard session.foreground, session.authenticated, session.health.status == .online,
        session.terminal == nil else { return }
      while !Task.isCancelled {
        await session.refreshAttention()
        do { try await Task.sleep(nanoseconds: 1_000_000_000) }
        catch { return }
      }
    }
    .onChange(of: session.overview?.projects.map(\.id)) { _ in initializeExpansion() }
    .onChange(of: session.generation) { _ in
      expanded.removeAll()
      initializedGeneration = nil
      query = ""
      showingKnowledgeInbox = false
      showingSessionSearch = false
      newTerminalProject = nil
      branchUpdatesTarget = nil
      renaming = nil
      moving = nil
      deleting = nil
      closingParentTarget = nil
      initializeExpansion()
    }
    .onChange(of: query) { state.setQuery($0) }
    .onChange(of: refreshTrigger) { _ in Task { await refreshHome() } }
    .onAppear { state.setActive(true); state.setQuery(query); initializeExpansion() }
    .onDisappear { state.setActive(false) }
    .toolbar {
      ToolbarItem(placement: .navigationBarTrailing) {
        HomeActionsMenu(
          session: session,
          remoteDesktop: remoteDesktop,
          canWrite: session.canWrite,
          showingSessionSearch: $showingSessionSearch,
          showingKnowledgeInbox: $showingKnowledgeInbox,
          showingScreenRecording: $showingScreenRecording,
          newProject: $newProject,
          showingDiagnostics: $showingDiagnostics,
          confirmingLogout: $confirmingLogout,
          refreshTrigger: $refreshTrigger
        ).equatable()
      }
    }
    .confirmationDialog("退出当前电脑登录？", isPresented: $confirmingLogout, titleVisibility: .visible) {
      Button("退出登录", role: .destructive) { Task { await session.logout() } }
      Button("取消", role: .cancel) {}
    } message: {
      Text("将清除这台电脑在本机的登录状态，电脑上的项目与终端不会关闭。")
    }
    .fullScreenCover(item: $branchUpdatesTarget) { target in
      BranchUpdatesView(session: session, terminalID: target.id, cwd: target.cwd,
        title: target.title)
    }
    .sheet(isPresented: $newProject) {
      NewProjectView(session: session) { id in
        expanded.insert(id)
        query = ""
      }.mobileAnalyticsScreen(.newProject)
    }
    .sheet(item: $renaming) { terminal in
      RenameTerminalView(session: session, terminal: terminal).mobileAnalyticsScreen(.renameTerminal)
    }
    .sheet(item: $newTerminalProject) { project in
      NewTerminalView(session: session, project: project, opened: { result in
        let generation = session.generation
        newTerminalProject = nil
        Task {
          await session.reload()
          guard generation == session.generation else { return }
          await session.openTerminal(result.terminalSessionId)
          if generation == session.generation && result.setupStatus == "revision_mismatch_skipped" {
            session.error = "检出的初始化命令与批准版本不符，已跳过。"
          }
        }
      }) { projectID in
        await session.createTerminal(projectID: projectID)
        newTerminalProject = nil
      }
    }
    .sheet(item: $moving) { terminal in
      MoveTerminalView(session: session, terminal: terminal) { id in
        expanded.insert(id)
        query = ""
      }
    }
    .sheet(isPresented: $showingScreenRecording, onDismiss: {
      guard let request = screenConversation else { return }
      screenConversation = nil
      guard request.generation == session.generation else { return }
      Task {
        await session.openTerminal(request.target.terminalSessionId)
        guard request.generation == session.generation,
              session.terminal?.id == request.target.terminalSessionId else { return }
        session.requestedConversation = request.target
      }
    }) {
      if #available(iOS 17.0, *) { ScreenRecordingBrowserView(session: session) { target in
        screenConversation = (target, session.generation)
        showingScreenRecording = false
      } }
      else { Text("屏幕记录回放需要 iOS 17 或更新版本").padding() }
    }
    .sheet(isPresented: $showingDiagnostics) { DiagnosticsView(session: session).mobileAnalyticsScreen(.diagnostics) }
    .sheet(item: $closingParentTarget) { target in
      TerminalSubtaskCloseSheet(session: session, target: target)
    }
    .confirmationDialog(
      "删除终端？", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
      titleVisibility: .visible
    ) {
      if let terminal = deleting {
        Button("删除 \(terminal.title)", role: .destructive) {
          let target = terminal
          deleting = nil
          Task { @MainActor in
            do {
              let outcome = try await session.closeTerminalWithSubtasks(
                id: target.id,
                action: "unbind",
                expectedChildren: []
              )
              if case .childrenChanged(let latestChildren) = outcome {
                closingParentTarget = PendingTerminalCloseTarget(
                  terminalSessionId: target.id,
                  title: target.title,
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
      }
      Button("取消", role: .cancel) { deleting = nil }
    } message: {
      Text("删除后将结束该远端终端会话。")
    }
  }
}

/// Only menu inputs invalidate the native menu, never list updates or polling ticks.
private struct HomeActionsMenu: View, Equatable {
  let session: AppSession
  let remoteDesktop: RemoteDesktopCoordinator
  let canWrite: Bool
  @Binding var showingSessionSearch: Bool
  @Binding var showingKnowledgeInbox: Bool
  @Binding var showingScreenRecording: Bool
  @Binding var newProject: Bool
  @Binding var showingDiagnostics: Bool
  @Binding var confirmingLogout: Bool
  @Binding var refreshTrigger: Int

  static func == (lhs: Self, rhs: Self) -> Bool {
    lhs.session === rhs.session
      && lhs.remoteDesktop === rhs.remoteDesktop
      && lhs.canWrite == rhs.canWrite
  }

  var body: some View {
    Menu {
      Section("工作台") {
        Button { session.showingDailyOverview = true } label: {
          Label("每日大盘", systemImage: "chart.bar.doc.horizontal")
        }.accessibilityIdentifier("daily-overview-entry")
        Button { showingSessionSearch = true } label: {
          Label("会话搜索", systemImage: "magnifyingglass")
        }.accessibilityIdentifier("session-search-entry")
        Button { showingKnowledgeInbox = true } label: {
          Label("自进化", systemImage: "sparkles")
        }.accessibilityIdentifier("knowledge-inbox-entry")
        Button { session.openScheduledTasks() } label: {
          Label("定时任务", systemImage: "clock.arrow.circlepath")
        }
      }
      Section("电脑与资源") {
        Button { remoteDesktop.managingHosts = true } label: {
          Label("Mac 桌面", systemImage: "display")
        }.accessibilityIdentifier("remote-desktop-hosts")
        Button { showingScreenRecording = true } label: {
          Label("屏幕记录", systemImage: "record.circle")
        }.accessibilityIdentifier("screen-recording-entry")
        Button { session.openDevelopmentResources() } label: {
          Label("开发资源", systemImage: "cpu")
        }.accessibilityIdentifier("development-resources-entry")
        Button { session.openEnergyMonitor() } label: {
          Label("耗电监控", systemImage: "bolt")
        }
      }
      Section("项目与维护") {
        Button { newProject = true } label: {
          Label("新增项目", systemImage: "folder.badge.plus")
        }.disabled(!canWrite)
        Button { refreshTrigger &+= 1 } label: {
          Label("刷新", systemImage: "arrow.clockwise")
        }
        Button { showingDiagnostics = true } label: {
          Label("诊断", systemImage: "stethoscope")
        }
      }
      Section {
        Button(role: .destructive) { confirmingLogout = true } label: {
          Label("退出登录", systemImage: "rectangle.portrait.and.arrow.right")
        }
      }
    } label: {
      Image(systemName: "ellipsis.circle")
    }.accessibilityLabel("首页操作")
  }
}

private struct NewProjectView: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  let created: (String) -> Void
  @State private var name = ""
  @State private var path = ""
  @State private var failure: String?
  @State private var busy = false

  var body: some View {
    NavigationView {
      Form {
        TextField("项目名称", text: $name).clarityMask()
        TextField("项目路径（可选）", text: $path).autocapitalization(.none).disableAutocorrection(true).clarityMask()
        if let failure { Text(failure).foregroundColor(.red) }
        Button(busy ? "创建中…" : "创建项目") {
          busy = true
          Task {
            do {
              let path = path.trimmingCharacters(in: .whitespacesAndNewlines)
              let result = try await session.createProject(
                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                path: path.isEmpty ? nil : path)
              created(result.id)
              dismiss()
            } catch { failure = displayError(error) }
            busy = false
          }
        }.disabled(
          busy || !session.canWrite || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }.disabled(busy)
        .navigationTitle("新增项目").navigationBarTitleDisplayMode(.inline)
        .toolbar { Button("关闭") { dismiss() }.disabled(busy) }
    }.navigationViewStyle(.stack).interactiveDismissDisabled(busy)
  }
}
