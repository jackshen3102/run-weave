import Combine
import Foundation

/// List membership and aggregate facts are distinct from each row's changing text.
@MainActor
final class HomeViewState: ObservableObject {
  private struct Member: Equatable {
    let id: String
    let projectID: String
    let source: TerminalSessionSource?
    let cwd: String
    let conversationKey: String?
    let state: TerminalState
    let programStatus: TerminalProgramStatus?
    let status: String
    let displayStatus: String
    let unread: Bool
    let pinnedAt: String?
    let doneAt: String?
  }
  private struct Group: Equatable {
    let project: TerminalProject
    let ids: [String]
    let total: Int
  }
  private struct Snapshot: Equatable {
    let groups: [Group]
    let members: [Member]
    let attentionSlots: [String: AttentionSlotHomeKey]
    let order: [String]
    let retainedIDs: [String]
    let bells: [String]
    let tasks: [TerminalTask]
    let expandedParentIDs: [String]
    let dismissedReceiptKeys: [String]
    let hasOverview: Bool
    let loading: Bool
  }

  @Published private(set) var revision = 0
  private weak var session: AppSession?
  private var query = ""
  private var active = true
  private var pending = false
  private var snapshot: Snapshot
  private var subscription: AnyCancellable?

  init(session: AppSession) {
    self.session = session
    snapshot = Self.read(session, query: "")
    subscription = Publishers.Merge3(
      session.home.changes,
      session.attentionRetention.objectWillChange,
      session.subtasks.changes
    ).sink { [weak self] in self?.invalidate() }
  }

  func setQuery(_ next: String) {
    guard query != next else { return }
    query = next; refresh()
  }
  func setActive(_ next: Bool) {
    guard active != next else { return }
    active = next
    if next { refresh() }
  }
  private func invalidate() {
    guard active, !pending else { return }
    pending = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.pending = false; self.refresh()
    }
  }
  private func refresh() {
    guard active, let session else { return }
    let next = Self.read(session, query: query)
    if snapshot != next { snapshot = next; revision += 1 }
  }
  private static func read(_ session: AppSession, query: String) -> Snapshot {
    let overview = session.overview
    return Snapshot(
      groups: HomeSubtaskGrouping.projectGroups(overview: overview, query: query, store: session.subtasks).map {
        Group(project: $0.project, ids: $0.sessions.map(\.id), total: $0.terminalCount)
      },
      members: (overview?.sessions ?? []).map {
        Member(id: $0.id, projectID: $0.projectId, source: $0.source, cwd: $0.cwd,
          conversationKey: $0.conversationKey,
          state: $0.terminalState, programStatus: $0.programStatus, status: $0.status,
          displayStatus: $0.displayStatus, unread: $0.hasUnreadCompletion, pinnedAt: $0.pinnedAt,
          doneAt: $0.doneAt)
      },
      attentionSlots: AttentionSlot.homeKeys(from: session.attentionSnapshot?.slots ?? []),
      order: session.attentionRetention.orderedIDs,
      retainedIDs: session.attentionRetention.retainedUntil.keys.sorted(),
      bells: session.bellMarkers.sorted(),
      tasks: session.subtasks.tasks,
      expandedParentIDs: session.subtasks.expandedParentIDs.sorted(),
      dismissedReceiptKeys: session.subtasks.dismissedReceiptKeys.sorted(),
      hasOverview: overview != nil, loading: session.loading)
  }
}
