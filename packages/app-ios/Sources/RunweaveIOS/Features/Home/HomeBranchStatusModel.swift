import Foundation
import Combine
import SwiftUI

@MainActor
final class HomeBranchStatusModel: ObservableObject {
  @Published private var values: [String: HomeBranchStatus] = [:]
  private var attempted: [String: Date] = [:]
  private var inFlight = Set<String>()
  private var rechecks = Set<String>()
  private var generation: Int?

  func status(for terminal: HomeTerminal, generation: Int, online: Bool) -> HomeBranchStatus? {
    guard self.generation == generation, var value = values[terminal.id],
      value.cwd == terminal.cwd else { return nil }
    if value.state == "ready" {
      let checked = value.checkedDate ?? .distantPast
      if !online || Date().timeIntervalSince(checked) >= 600 { value.state = "stale" }
    }
    return value
  }

  private func setValue(_ next: HomeBranchStatus, for id: String) {
    if values[id] != next { values[id] = next }
  }

  func refresh(session: AppSession, terminals: [HomeTerminal], force: Bool = false,
    recheck: Bool = false) async {
    let epoch = session.generation
    if generation != epoch {
      generation = epoch
      if !values.isEmpty { values = [:] }
      attempted = [:]
      inFlight = []
      rechecks = []
    }
    guard session.authenticated, session.foreground, session.terminal == nil, session.health.status == .online,
      let api = session.api, !Task.isCancelled else { return }
    if recheck { rechecks.formUnion(terminals.map(\.id)) }
    let candidates = terminals.filter { terminal in
      let state = values[terminal.id]?.state
      let retryInterval: TimeInterval = state == "stale" || state == "unavailable" ? 30 : 600
      return !inFlight.contains(terminal.id) && (force || rechecks.contains(terminal.id)
        || values[terminal.id]?.cwd != terminal.cwd
        || Date().timeIntervalSince(attempted[terminal.id] ?? .distantPast) >= retryInterval)
    }
    // Bound each HTTP request, including unusually large attention lists.
    for start in stride(from: 0, to: candidates.count, by: 4) {
      guard !Task.isCancelled, session.generation == epoch, session.foreground, session.terminal == nil else { return }
      let batch = Array(candidates[start..<min(start + 4, candidates.count)])
      let ids = Set(batch.map(\.id))
      inFlight.formUnion(ids)
      do {
        let response = try await api.homeBranchStatuses(ids: Array(ids), refresh: force)
        guard !Task.isCancelled, session.generation == epoch, generation == epoch else {
          if generation == epoch { inFlight.subtract(ids) }
          return
        }
        for terminal in batch {
          if let value = response.statuses.first(where: {
            $0.terminalSessionId == terminal.id && $0.cwd == terminal.cwd
          }) {
            setValue(value, for: terminal.id)
            attempted[terminal.id] = value.state == "ready" ? (value.checkedDate ?? Date()) : Date()
          } else {
            setValue(
              HomeBranchStatus(terminalSessionId: terminal.id,
                cwd: terminal.cwd, state: "unavailable", baseBranch: nil, behind: nil, checkedAt: nil),
              for: terminal.id
            )
            attempted[terminal.id] = Date()
          }
        }
      } catch {
        guard !Task.isCancelled, session.generation == epoch, generation == epoch else {
          if generation == epoch { inFlight.subtract(ids) }
          return
        }
        for terminal in batch {
          if var value = values[terminal.id], value.cwd == terminal.cwd {
            value.state = value.behind == nil ? "unavailable" : "stale"
            setValue(value, for: terminal.id)
          } else {
            setValue(
              HomeBranchStatus(terminalSessionId: terminal.id,
                cwd: terminal.cwd, state: "unavailable", baseBranch: nil, behind: nil, checkedAt: nil),
              for: terminal.id
            )
          }
          attempted[terminal.id] = Date()
        }
      }
      if generation == epoch {
        inFlight.subtract(ids)
        rechecks.subtract(ids)
      }
    }
    let retained = Set(terminals.map(\.id))
    let filtered = values.filter { retained.contains($0.key) }
    if filtered != values { values = filtered }
    attempted = attempted.filter { retained.contains($0.key) }
    rechecks.formIntersection(retained)
  }
}

struct HomeBranchStatusLabel: View {
  let status: HomeBranchStatus

  private var tint: Color {
    status.state != "ready" ? .secondary : (status.behind ?? 0) > 0 ? .orange : .secondary
  }

  var body: some View {
    if status.state != "not-repository" {
      HStack(spacing: 3) {
        if let base = status.baseBranch, let behind = status.behind {
          Text(base).lineLimit(1).truncationMode(.middle)
          Text(behind >= branchUpdatesLimit ? branchUpdatesCountLabel(behind) : behind > 0 ? "↓\(behind)" : "✓").monospacedDigit().fixedSize()
        }
        if status.state != "ready" { Text("待更新").fixedSize() }
        Image(systemName: "chevron.right")
          .font(.system(size: 8, weight: .semibold))
          .opacity(0.75)
      }
      .foregroundColor(tint)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(tint.opacity(0.12), in: Capsule())
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(accessibilityText)
    }
  }

  private var accessibilityText: String {
    guard let base = status.baseBranch, let behind = status.behind else { return "分支状态待更新" }
    let comparison = behind > 0 ? "\(base) 待同步提交，\(branchUpdatesCountLabel(behind))" : "与 \(base) 无落差"
    return comparison + (status.state == "ready" ? "" : "，待更新")
  }
}
