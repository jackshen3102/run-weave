import Foundation

// Source: packages/shared/src/terminal/runtime/state-projection.ts
struct TerminalSessionStateProjection: Codable, Equatable {
  let revision: Int
  let status: String
  let terminalState: TerminalState
  let programStatus: TerminalProgramStatus?
  let displayStatus: String
  let displayStatusLabel: String
}

enum TerminalStateProjection {
  static func deriveHookProgramStatus(state: String, exited: Bool) -> TerminalProgramStatus? {
    guard !exited else { return nil }
    let mapped: String? = [
      "agent_running": "working",
      "agent_starting": "starting",
      "agent_idle": "idle",
    ][state]
    return mapped.map {
      TerminalProgramStatus(state: $0, source: "hook", observedAt: nil, kind: nil)
    }
  }

  static func deriveDisplayStatus(state: String, exited: Bool) -> (String, String) {
    if exited { return ("exited", "Exited") }
    switch state {
    case "agent_running": return ("running", "Agent Running")
    case "agent_starting": return ("agent-starting", "Agent Starting")
    case "agent_idle": return ("agent-idle", "Agent Idle")
    default: return ("idle", "Idle")
    }
  }

  @discardableResult
  static func applySessionProjection(
    _ incoming: TerminalSessionStateProjection,
    to terminal: inout HomeTerminal
  ) -> Bool {
    let currentRevision = terminal.projectionRevision ?? 0
    guard incoming.revision > currentRevision else { return false }
    if incoming.terminalState.state == "agent_running",
      terminal.terminalState.state != "agent_running"
    {
      terminal.conversationRevision = UUID().uuidString
    }
    terminal.projectionRevision = incoming.revision
    terminal.status = incoming.status
    terminal.terminalState = incoming.terminalState
    terminal.programStatus = incoming.programStatus
    terminal.displayStatus = incoming.displayStatus
    terminal.displayStatusLabel = incoming.displayStatusLabel
    return true
  }

  static func applyLegacySessionStateChange(
    state: String,
    agent: String?,
    reason: String? = nil,
    to terminal: inout HomeTerminal
  ) {
    if state == "agent_running", terminal.terminalState.state != "agent_running" {
      terminal.conversationRevision = UUID().uuidString
    }
    terminal.terminalState = TerminalState(state: state, agent: agent)
    if reason == "exit" {
      terminal.status = "exited"
      terminal.programStatus = nil
    }
    let exited = terminal.status == "exited"
    if terminal.programStatus?.source != "osc" {
      terminal.programStatus = deriveHookProgramStatus(state: state, exited: exited)
    }
    let pair = deriveDisplayStatus(state: state, exited: exited)
    terminal.displayStatus = pair.0
    terminal.displayStatusLabel = pair.1
  }
}
