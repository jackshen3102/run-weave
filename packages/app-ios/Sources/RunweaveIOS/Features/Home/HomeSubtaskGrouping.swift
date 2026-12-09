import Foundation
import SwiftUI

enum SubtaskBadgeTone: String, Equatable {
  case failure
  case warning
  case pending
  case active
  case idle

  var color: Color {
    switch self {
    case .failure: return .red
    case .warning: return .orange
    case .pending: return .blue
    case .active: return .green
    case .idle: return .secondary
    }
  }
}

struct HomeParentSubtaskBadge: Equatable {
  let parentSessionID: String
  let totalCount: Int
  let activeCount: Int
  let pendingReceiptCount: Int
  let manualReceiptCount: Int
  let tone: SubtaskBadgeTone
  let isExpanded: Bool

  var label: String {
    activeCount > 0 ? "子 \(activeCount)/\(totalCount)" : "子 \(totalCount)"
  }
}

struct HomeProjectSubtaskRow: Identifiable, Equatable {
  let terminal: HomeTerminal
  let parentSessionID: String?
  let childTask: TerminalTask?
  let parentBadge: HomeParentSubtaskBadge?
  let pendingReceiptCount: Int
  let manualReceiptCount: Int

  var id: String { terminal.id }
  var isIndentedChild: Bool { parentSessionID != nil }
}

struct HomeAttentionEntry: Identifiable, Equatable {
  let terminal: HomeTerminal
  let parentSourceTitle: String?
  let childTask: TerminalTask?
  let pendingReceiptCount: Int
  let manualReceiptCount: Int

  var id: String { terminal.id }
}

enum HomeSubtaskGrouping {
  @MainActor
  static func projectGroups(
    overview: HomeOverview?,
    query: String,
    store: TerminalSubtaskStore
  ) -> [HomeGroup] {
    guard let overview else { return [] }
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if trimmed.isEmpty {
      return overview.groups(matching: "")
    }
    var sessionsByProject: [String: [HomeTerminal]] = [:]
    for terminal in overview.sessions {
      sessionsByProject[HomeOverview.parentProjectID(terminal.projectId), default: []].append(terminal)
    }
    let childTaskBySessionID = Dictionary(
      store.tasks.compactMap { task -> (String, TerminalTask)? in
        guard task.isDeliverToSource, let childID = task.terminalSessionId else { return nil }
        return (childID, task)
      },
      uniquingKeysWith: { _, latest in latest }
    )

    func matches(_ values: [String?]) -> Bool {
      values.contains {
        $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().contains(trimmed) == true
      }
    }

    return overview.projects.compactMap { project in
      let all = sessionsByProject[project.id] ?? []
      let projectMatches = matches([project.name, project.path])
      if projectMatches {
        return HomeGroup(project: project, sessions: all, terminalCount: all.count)
      }
      var matchedIDs = Set<String>()
      for terminal in all {
        let task = childTaskBySessionID[terminal.id]
        if matches([
          terminal.title, terminal.subtitle, terminal.conversationPreview?.userText,
          terminal.conversationPreview?.agentText, terminal.command, terminal.activeCommand,
          terminal.cwd, task?.goal,
        ]) {
          matchedIDs.insert(terminal.id)
          if let parentID = task?.sourceTerminalSessionId,
            all.contains(where: { $0.id == parentID })
          {
            matchedIDs.insert(parentID)
          }
        }
      }
      let visible = all.filter { matchedIDs.contains($0.id) }
      guard !visible.isEmpty else { return nil }
      return HomeGroup(project: project, sessions: visible, terminalCount: all.count)
    }
  }

  @MainActor
  static func projectRows(
    in group: HomeGroup,
    store: TerminalSubtaskStore,
    searching: Bool
  ) -> [HomeProjectSubtaskRow] {
    let sessionsByID = Dictionary(uniqueKeysWithValues: group.sessions.map { ($0.id, $0) })
    var foldedChildTaskBySessionID: [String: TerminalTask] = [:]
    var childrenByParentID: [String: [(HomeTerminal, TerminalTask)]] = [:]

    for task in store.tasks where task.isDeliverToSource {
      guard let childID = task.terminalSessionId,
        let parentID = task.sourceTerminalSessionId,
        parentID != childID,
        let childTerminal = sessionsByID[childID],
        sessionsByID[parentID] != nil
      else { continue }
      foldedChildTaskBySessionID[childID] = task
      childrenByParentID[parentID, default: []].append((childTerminal, task))
    }

    // Preserve group session ordering within each parent's child list.
    let orderIndex = Dictionary(
      uniqueKeysWithValues: group.sessions.enumerated().map { ($0.element.id, $0.offset) }
    )
    for parentID in childrenByParentID.keys {
      childrenByParentID[parentID]?.sort {
        (orderIndex[$0.0.id] ?? Int.max) < (orderIndex[$1.0.id] ?? Int.max)
      }
    }

    var rows: [HomeProjectSubtaskRow] = []
    for terminal in group.sessions {
      if foldedChildTaskBySessionID[terminal.id] != nil { continue }

      let receipts = store.receiptItems(forParent: terminal.id)
      let pendingCount = receipts.filter(\.isPending).count
      let manualCount = receipts.filter(\.isManualOnly).count

      let children = childrenByParentID[terminal.id] ?? []
      let isExpanded = searching ? !children.isEmpty : store.isParentExpanded(terminal.id)
      let badge: HomeParentSubtaskBadge?
      if !children.isEmpty {
        let activeCount = children.filter { pair in pair.1.isRunning(terminal: pair.0) }.count
        let hasFailure = children.contains { store.hasUndismissedFailedReceipt(for: $0.1) }
        let hasNeedsDecision = children.contains {
          $0.1.latestDispatch?.sourceDelivery?.receipt?.needsDecision == true
        }
        let tone: SubtaskBadgeTone
        if hasFailure {
          tone = .failure
        } else if hasNeedsDecision || manualCount > 0 {
          tone = .warning
        } else if pendingCount > 0 {
          tone = .pending
        } else if activeCount > 0 {
          tone = .active
        } else {
          tone = .idle
        }
        badge = HomeParentSubtaskBadge(
          parentSessionID: terminal.id,
          totalCount: children.count,
          activeCount: activeCount,
          pendingReceiptCount: pendingCount,
          manualReceiptCount: manualCount,
          tone: tone,
          isExpanded: isExpanded
        )
      } else {
        badge = nil
      }

      rows.append(
        HomeProjectSubtaskRow(
          terminal: terminal,
          parentSessionID: nil,
          childTask: nil,
          parentBadge: badge,
          pendingReceiptCount: pendingCount,
          manualReceiptCount: manualCount
        )
      )

      if isExpanded {
        for (childTerminal, task) in children {
          rows.append(
            HomeProjectSubtaskRow(
              terminal: childTerminal,
              parentSessionID: terminal.id,
              childTask: task,
              parentBadge: nil,
              pendingReceiptCount: 0,
              manualReceiptCount: 0
            )
          )
        }
      }
    }
    return rows
  }

  @MainActor
  static func attentionEntries(
    groups: [HomeGroup],
    allSessions: [HomeTerminal],
    orderedIDs: [String],
    attentionSlots: [String: AttentionSlot],
    retainedUntil: [String: Date],
    online: Bool,
    store: TerminalSubtaskStore
  ) -> [HomeAttentionEntry] {
    let allByID = Dictionary(uniqueKeysWithValues: allSessions.map { ($0.id, $0) })
    let now = Date()
    var visibleByID: [String: HomeAttentionEntry] = [:]

    for terminal in groups.flatMap(\.sessions) {
      if let childTask = store.task(forChildSession: terminal.id),
        let parentID = childTask.sourceTerminalSessionId,
        parentID != terminal.id,
        let parentTerminal = allByID[parentID]
      {
        guard store.childNeedsHumanIntervention(
          task: childTask,
          terminal: terminal,
          attentionSlot: attentionSlots[terminal.id]
        ) else { continue }
        visibleByID[terminal.id] = HomeAttentionEntry(
          terminal: terminal,
          parentSourceTitle: parentTerminal.title,
          childTask: childTask,
          pendingReceiptCount: 0,
          manualReceiptCount: 0
        )
        continue
      }

      let receipts = store.receiptItems(forParent: terminal.id)
      let pendingCount = receipts.filter(\.isPending).count
      let manualCount = receipts.filter(\.isManualOnly).count
      let hasReceipts = !receipts.isEmpty
      let standardVisible =
        (attentionSlots[terminal.id].map { online || $0.state != "working" } ?? false)
        || terminal.hasUnreadCompletion
        || (online && terminal.isAgentActive)
        || terminal.pinnedAt != nil
        || (retainedUntil[terminal.id].map { $0 > now } ?? false)
        || hasReceipts

      guard standardVisible else { continue }
      visibleByID[terminal.id] = HomeAttentionEntry(
        terminal: terminal,
        parentSourceTitle: nil,
        childTask: nil,
        pendingReceiptCount: pendingCount,
        manualReceiptCount: manualCount
      )
    }

    return orderedIDs.compactMap { visibleByID[$0] }
  }
}
