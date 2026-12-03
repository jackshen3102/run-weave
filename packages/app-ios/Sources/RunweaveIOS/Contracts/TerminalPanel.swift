import Foundation

// Source: packages/shared/src/terminal/{codex-context,panel}.ts
struct CodexConversationContext: Decodable, Equatable {
  struct Side: Decodable, Equatable {
    let threadId: String
    let parentThreadId: String
  }

  let primaryThreadId: String?
  let displayedThreadId: String?
  let sides: [Side]?
  let displayedRunning: Bool
  let closed: Bool

  var isDisplayingSideChat: Bool {
    guard !closed, let displayed = displayedThreadId, !displayed.isEmpty else { return false }
    if let primary = primaryThreadId, !primary.isEmpty {
      return displayed != primary
    }
    return sides?.contains(where: { $0.threadId == displayed }) == true
  }
}

struct TerminalPanelItem: Decodable, Equatable, Identifiable {
  let panelId: String
  let terminalSessionId: String
  let alias: String?
  let threadId: String?
  let threadProvider: String?
  let lastThreadId: String?
  let lastThreadProvider: String?
  let lastThreadUpdatedAt: String?
  let terminalState: TerminalState?
  let programStatus: TerminalProgramStatus?
  let status: String
  let focused: Bool?
  let codexContext: CodexConversationContext?

  var id: String { panelId }
}

struct TerminalPanelWorkspace: Decodable, Equatable {
  let terminalSessionId: String
  let activePanelId: String
  let panels: [TerminalPanelItem]

  var activePanel: TerminalPanelItem? {
    panels.first(where: { $0.panelId == activePanelId })
  }

  func panel(id: String?) -> TerminalPanelItem? {
    if let id, !id.isEmpty, let matched = panels.first(where: { $0.panelId == id }) {
      return matched
    }
    return activePanel
  }
}
