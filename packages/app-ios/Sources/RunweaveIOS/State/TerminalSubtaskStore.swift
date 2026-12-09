import Combine
import CryptoKit
import Foundation

struct TerminalSubtaskReceiptItem: Identifiable, Equatable {
  let task: TerminalTask
  let dispatch: TerminalTaskDispatch
  let state: String
  let manualReason: String?
  let dismissKey: String?
  let sortKey: String

  var id: String { "\(task.taskId)::\(dispatch.dispatchId)" }
  var isPending: Bool { state == "pending" }
  var isManualOnly: Bool { state == "manual_only" }
  var isDeliveryUnknown: Bool { manualReason == "delivery_unknown" }
  var isFailed: Bool { dispatch.isFailed }
}

/// Connection-scoped subtask state store. Does not forward mutations to AppSession.objectWillChange
/// and binds request validity to connection scope rather than AppSession.generation so transport
/// replacements (replaceRouteTransport) never freeze live updates.
@MainActor
final class TerminalSubtaskStore {
  let changes = PassthroughSubject<Void, Never>()

  private(set) var tasks: [TerminalTask] = []
  private(set) var hasLoaded = false
  private(set) var expandedParentIDs: Set<String> = []
  private(set) var dismissedReceiptKeys: Set<String> = []

  private var scope: String?
  private var expandedKey: String?
  private var dismissedKey: String?
  private var expandedReadable = true
  private var dismissedReadable = true

  private var fetchToken = 0
  private var debounceTask: Task<Void, Never>?
  private var inFlightTask: Task<Void, Never>?
  private var refreshPending = false

  func activate(scope: String?) {
    suspend()
    fetchToken += 1
    self.scope = scope
    tasks = []
    hasLoaded = false
    expandedParentIDs = []
    dismissedReceiptKeys = []
    expandedReadable = true
    dismissedReadable = true

    if let scope {
      let digest = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
      expandedKey = "native.subtaskExpandedParents.v1." + digest
      dismissedKey = "native.subtaskDismissedReceipts.v1." + digest
      if let expandedKey, let data = DevicePreferences.store.data(forKey: expandedKey) {
        do { expandedParentIDs = Set(try JSONDecoder().decode([String].self, from: data)) }
        catch { expandedReadable = false }
      }
      if let dismissedKey, let data = DevicePreferences.store.data(forKey: dismissedKey) {
        do { dismissedReceiptKeys = Set(try JSONDecoder().decode([String].self, from: data)) }
        catch { dismissedReadable = false }
      }
    } else {
      expandedKey = nil
      dismissedKey = nil
    }
    changes.send()
  }

  func forget() {
    suspend()
    fetchToken += 1
    if let expandedKey { DevicePreferences.store.removeObject(forKey: expandedKey) }
    if let dismissedKey { DevicePreferences.store.removeObject(forKey: dismissedKey) }
    tasks = []
    hasLoaded = false
    expandedParentIDs = []
    dismissedReceiptKeys = []
    expandedReadable = true
    dismissedReadable = true
    changes.send()
  }

  func suspend() {
    debounceTask?.cancel()
    debounceTask = nil
    inFlightTask?.cancel()
    inFlightTask = nil
    refreshPending = false
  }

  func scheduleRefresh(session: AppSession, immediate: Bool = false) {
    guard let activeScope = scope, session.connection?.scope == activeScope,
      session.authenticated, session.foreground, session.health.status == .online
    else { return }
    refreshPending = true
    if inFlightTask != nil { return }
    if immediate {
      debounceTask?.cancel()
      debounceTask = nil
      startInFlightRefresh(session: session, activeScope: activeScope)
      return
    }
    guard debounceTask == nil else { return }
    debounceTask = Task { [weak self, weak session] in
      do { try await Task.sleep(nanoseconds: 100_000_000) } catch { return }
      guard let self, let session, !Task.isCancelled else { return }
      self.debounceTask = nil
      guard self.scope == activeScope, session.connection?.scope == activeScope,
        session.authenticated, session.foreground, session.health.status == .online
      else {
        self.refreshPending = false
        return
      }
      self.startInFlightRefresh(session: session, activeScope: activeScope)
    }
  }

  func refreshNow(session: AppSession) async {
    guard let activeScope = scope, session.connection?.scope == activeScope,
      session.authenticated, session.foreground, session.health.status == .online,
      let api = session.api
    else { return }
    debounceTask?.cancel()
    debounceTask = nil
    fetchToken += 1
    let token = fetchToken
    do {
      let fetched = try await TerminalTaskService(api: api).listSubtasks(deliverToSource: true)
      guard scope == activeScope, fetchToken == token, !Task.isCancelled else { return }
      applyFetchedTasks(fetched)
    } catch {
      // Preserve last known subtask snapshot on transient failure.
    }
  }

  func refreshForParent(_ parentID: String, session: AppSession) async throws -> [TerminalTask] {
    guard let activeScope = scope, session.connection?.scope == activeScope,
      let api = session.api
    else { throw APIError.offline }
    let fetched = try await TerminalTaskService(api: api).listSubtasks(
      sourceTerminalSessionId: parentID,
      deliverToSource: true
    )
    guard scope == activeScope, !Task.isCancelled else { throw CancellationError() }
    var merged = tasks.filter { $0.sourceTerminalSessionId != parentID }
    merged.append(contentsOf: fetched)
    if merged != tasks {
      tasks = merged
      changes.send()
    }
    return fetched
  }

  private func startInFlightRefresh(session: AppSession, activeScope: String) {
    guard inFlightTask == nil else { return }
    inFlightTask = Task { [weak self, weak session] in
      guard let self else { return }
      defer { self.inFlightTask = nil }
      while self.refreshPending, !Task.isCancelled {
        self.refreshPending = false
        guard let session, self.scope == activeScope,
          session.connection?.scope == activeScope,
          session.authenticated, session.foreground, session.health.status == .online,
          let api = session.api
        else { break }
        self.fetchToken += 1
        let token = self.fetchToken
        do {
          let fetched = try await TerminalTaskService(api: api).listSubtasks(deliverToSource: true)
          guard self.scope == activeScope, self.fetchToken == token, !Task.isCancelled else { continue }
          self.applyFetchedTasks(fetched)
        } catch {
          if error is CancellationError || Task.isCancelled { break }
        }
      }
    }
  }

  private func applyFetchedTasks(_ fetched: [TerminalTask]) {
    let changed = !hasLoaded || tasks != fetched
    tasks = fetched
    hasLoaded = true
    if changed { changes.send() }
  }

  func upsert(_ task: TerminalTask) {
    var next = tasks
    if let index = next.firstIndex(where: { $0.taskId == task.taskId }) {
      if task.isDeliverToSource {
        next[index] = task
      } else {
        next.remove(at: index)
      }
    } else if task.isDeliverToSource {
      next.append(task)
    }
    if next != tasks {
      tasks = next
      changes.send()
    }
  }

  func removeSessions(_ sessionIDs: Set<String>) {
    guard !sessionIDs.isEmpty else { return }
    var changed = false
    let nextTasks = tasks.filter { task in
      if let childID = task.terminalSessionId, sessionIDs.contains(childID) { return false }
      if let sourceID = task.sourceTerminalSessionId, sessionIDs.contains(sourceID) { return false }
      return true
    }
    if nextTasks != tasks {
      tasks = nextTasks
      changed = true
    }
    let nextExpanded = expandedParentIDs.subtracting(sessionIDs)
    if nextExpanded != expandedParentIDs {
      expandedParentIDs = nextExpanded
      saveExpandedParents()
      changed = true
    }
    if changed { changes.send() }
  }

  func isParentExpanded(_ parentID: String) -> Bool {
    expandedParentIDs.contains(parentID)
  }

  func toggleParentExpanded(_ parentID: String) {
    if expandedParentIDs.contains(parentID) {
      expandedParentIDs.remove(parentID)
    } else {
      expandedParentIDs.insert(parentID)
    }
    saveExpandedParents()
    changes.send()
  }

  func receiptDismissKey(taskID: String, dispatchID: String, completedAt: String) -> String {
    "\(scope ?? "default")::\(taskID)::\(dispatchID)::\(completedAt)"
  }

  func isReceiptDismissed(taskID: String, dispatchID: String, completedAt: String) -> Bool {
    dismissedReceiptKeys.contains(
      receiptDismissKey(taskID: taskID, dispatchID: dispatchID, completedAt: completedAt)
    )
  }

  func dismissReceipt(taskID: String, dispatchID: String, completedAt: String) {
    let key = receiptDismissKey(taskID: taskID, dispatchID: dispatchID, completedAt: completedAt)
    guard !dismissedReceiptKeys.contains(key) else { return }
    dismissedReceiptKeys.insert(key)
    saveDismissedReceipts()
    changes.send()
  }

  func tasks(forParent parentID: String) -> [TerminalTask] {
    tasks.filter { $0.isDeliverToSource && $0.sourceTerminalSessionId == parentID }
  }

  func task(forChildSession sessionID: String) -> TerminalTask? {
    tasks.first { $0.isDeliverToSource && $0.terminalSessionId == sessionID }
  }

  func liveChildren(
    forParent parentID: String,
    overview: HomeOverview?
  ) -> [CloseTerminalSessionChildSummary] {
    let liveIDs = overview.map { Set($0.sessions.map(\.id)) }
    return tasks.compactMap { task in
      guard task.isDeliverToSource,
        task.sourceTerminalSessionId == parentID,
        let childSessionID = task.terminalSessionId
      else { return nil }
      if let liveIDs {
        guard liveIDs.contains(childSessionID) else { return nil }
      } else if task.terminalSessionAlive == false {
        return nil
      }
      return CloseTerminalSessionChildSummary(
        taskId: task.taskId,
        terminalSessionId: childSessionID,
        control: task.control,
        goal: task.goal,
        phase: task.phase
      )
    }
  }

  func receiptItems(forParent parentID: String) -> [TerminalSubtaskReceiptItem] {
    var list: [TerminalSubtaskReceiptItem] = []
    for task in tasks where task.isDeliverToSource && task.sourceTerminalSessionId == parentID {
      for dispatch in task.dispatches {
        guard let delivery = dispatch.sourceDelivery else { continue }
        if delivery.state == "pending" {
          let sortKey = delivery.receipt?.completedAt
            ?? dispatch.sentAt
            ?? dispatch.createdAt
            ?? task.updatedAt
          list.append(
            TerminalSubtaskReceiptItem(
              task: task,
              dispatch: dispatch,
              state: "pending",
              manualReason: nil,
              dismissKey: nil,
              sortKey: sortKey
            )
          )
        } else if delivery.state == "manual_only", let receipt = delivery.receipt {
          let key = receiptDismissKey(
            taskID: task.taskId,
            dispatchID: dispatch.dispatchId,
            completedAt: receipt.completedAt
          )
          if dismissedReceiptKeys.contains(key) { continue }
          list.append(
            TerminalSubtaskReceiptItem(
              task: task,
              dispatch: dispatch,
              state: "manual_only",
              manualReason: delivery.manualReason,
              dismissKey: key,
              sortKey: receipt.completedAt
            )
          )
        }
      }
    }
    list.sort { $0.sortKey > $1.sortKey }
    return list
  }

  func hasUndismissedFailedReceipt(for task: TerminalTask) -> Bool {
    for dispatch in task.dispatches {
      guard let delivery = dispatch.sourceDelivery,
        let receipt = delivery.receipt,
        receipt.isFailure
      else { continue }
      if delivery.state == "manual_only" {
        if !isReceiptDismissed(
          taskID: task.taskId,
          dispatchID: dispatch.dispatchId,
          completedAt: receipt.completedAt
        ) {
          return true
        }
      } else if delivery.state == "pending" || dispatch.dispatchId == task.latestDispatch?.dispatchId {
        return true
      }
    }
    return false
  }

  func childNeedsHumanIntervention(
    task: TerminalTask,
    terminal: HomeTerminal,
    attentionSlot: AttentionSlot?
  ) -> Bool {
    if task.latestDispatch?.sourceDelivery?.receipt?.needsDecision == true {
      return true
    }
    for dispatch in task.dispatches {
      guard let delivery = dispatch.sourceDelivery,
        let receipt = delivery.receipt,
        receipt.needsDecision
      else { continue }
      if delivery.state == "manual_only" {
        if !isReceiptDismissed(
          taskID: task.taskId,
          dispatchID: dispatch.dispatchId,
          completedAt: receipt.completedAt
        ) {
          return true
        }
      } else if delivery.state == "pending" {
        return true
      }
    }
    if let state = terminal.programStatus?.state, state == "blocked" || state == "error" {
      return true
    }
    if let slotState = attentionSlot?.state,
      slotState == "needs_action" || slotState == "blocked" || slotState == "failed"
    {
      return true
    }
    if hasUndismissedFailedReceipt(for: task) {
      return true
    }
    return false
  }

  func attentionCandidateIDs(
    overview: HomeOverview?,
    attentionSlots: [AttentionSlot]
  ) -> Set<String> {
    guard let overview else { return [] }
    let sessionsByID = Dictionary(uniqueKeysWithValues: overview.sessions.map { ($0.id, $0) })
    let slotsByID = Dictionary(
      attentionSlots.map { ($0.terminalSessionId, $0) },
      uniquingKeysWith: { first, _ in first }
    )
    var ids = Set<String>()
    for task in tasks where task.isDeliverToSource {
      if let childID = task.terminalSessionId, let childTerminal = sessionsByID[childID] {
        if childNeedsHumanIntervention(
          task: task,
          terminal: childTerminal,
          attentionSlot: slotsByID[childID]
        ) {
          ids.insert(childID)
        }
      }
      if let parentID = task.sourceTerminalSessionId, sessionsByID[parentID] != nil {
        if !receiptItems(forParent: parentID).isEmpty {
          ids.insert(parentID)
        }
      }
    }
    return ids
  }

  func launchDisabledReason(
    terminalID: String,
    details: TerminalDetails?,
    homeTerminal: HomeTerminal?,
    canWrite: Bool
  ) -> String? {
    if task(forChildSession: terminalID) != nil {
      return "受控子任务终端内禁止再次派发二级子任务"
    }
    if details?.source?.terminalOrigin?.isCodeReview == true
      || homeTerminal?.source?.terminalOrigin?.isCodeReview == true
    {
      return "独立代码 Review 终端不支持派发子任务"
    }
    if !canWrite {
      return "当前离线或不可写入，暂不可派发子任务"
    }
    if (homeTerminal?.status ?? details?.status) != "running" {
      return "仅运行中的终端可派发子任务"
    }
    return nil
  }

  private func saveExpandedParents() {
    guard expandedReadable, let expandedKey,
      let data = try? JSONEncoder().encode(expandedParentIDs.sorted())
    else { return }
    DevicePreferences.store.set(data, forKey: expandedKey)
  }

  private func saveDismissedReceipts() {
    guard dismissedReadable, let dismissedKey,
      let data = try? JSONEncoder().encode(dismissedReceiptKeys.sorted())
    else { return }
    DevicePreferences.store.set(data, forKey: dismissedKey)
  }
}
