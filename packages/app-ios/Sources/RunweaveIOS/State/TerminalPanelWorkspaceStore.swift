import Combine
import Foundation

/// Per-connection, per-terminal in-memory cache and change publisher for active panel workspaces.
/// Updated from terminal panel events and `GET /api/terminal/session/:id/panels` without broadcasting
/// through `AppSession.objectWillChange`.
@MainActor
final class TerminalPanelWorkspaceStore {
  private static let panelEventKinds = Set([
    "terminal_panel_created",
    "terminal_panel_updated",
    "terminal_panel_deleted",
    "terminal_panel_focused",
    "terminal_panel_input_sent",
  ])

  private var workspacesByScope: [String: [String: TerminalPanelWorkspace]] = [:]
  private var subjectsByScope: [String: [String: PassthroughSubject<TerminalPanelWorkspace, Never>]] = [:]

  func workspace(scope: String?, terminalID: String) -> TerminalPanelWorkspace? {
    guard let scope else { return nil }
    return workspacesByScope[scope]?[terminalID]
  }

  func publisher(scope: String?, terminalID: String) -> AnyPublisher<TerminalPanelWorkspace, Never> {
    guard let scope else { return Empty().eraseToAnyPublisher() }
    if let existing = subjectsByScope[scope]?[terminalID] {
      return existing.eraseToAnyPublisher()
    }
    let subject = PassthroughSubject<TerminalPanelWorkspace, Never>()
    subjectsByScope[scope, default: [:]][terminalID] = subject
    return subject.eraseToAnyPublisher()
  }

  func store(_ workspace: TerminalPanelWorkspace, scope: String?) {
    guard let scope else { return }
    let terminalID = workspace.terminalSessionId
    if workspacesByScope[scope]?[terminalID] == workspace { return }
    workspacesByScope[scope, default: [:]][terminalID] = workspace
    subjectsByScope[scope]?[terminalID]?.send(workspace)
  }

  func apply(_ batch: [TerminalEvent], scope: String?) {
    guard let scope else { return }
    for event in batch where Self.panelEventKinds.contains(event.kind) {
      guard let workspace = event.payload.workspace else { continue }
      store(workspace, scope: scope)
    }
  }

  func remove(scope: String?, terminalID: String) {
    guard let scope else { return }
    workspacesByScope[scope]?.removeValue(forKey: terminalID)
    subjectsByScope[scope]?.removeValue(forKey: terminalID)
  }

  func removeScope(_ scope: String?) {
    guard let scope else { return }
    workspacesByScope.removeValue(forKey: scope)
    subjectsByScope.removeValue(forKey: scope)
  }
}
