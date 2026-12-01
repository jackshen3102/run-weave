import Foundation

enum HomeOverviewEventPatcher {
  static func failedConversationPreviews(for targets: [HomeTerminal]) -> HomeConversationPreviewsResponse {
    HomeConversationPreviewsResponse(sessions: targets.compactMap {
      guard let key = $0.conversationKey else { return nil }
      return .init(terminalSessionId: $0.id, conversationKey: key,
        conversationPreview: HomeConversationPreview(threadId: "", provider: "", available: false,
          availability: "read_failed", turnId: nil, userText: nil, agentText: nil))
    })
  }

  static func preserveConversationPreviews(from previous: HomeOverview?, into value: inout HomeOverview) {
    for index in value.sessions.indices {
      let item = value.sessions[index]
      if let old = previous?.sessions.first(where: { $0.id == item.id }),
        item.conversationKey != nil, old.conversationKey == item.conversationKey {
        value.sessions[index].conversationPreview = old.conversationPreview
        value.sessions[index].conversationRevision = old.terminalState.state != "agent_running"
          && item.terminalState.state == "agent_running" ? UUID().uuidString : old.conversationRevision
      }
    }
  }

  @discardableResult
  static func patchConversationPreviews(
    _ response: HomeConversationPreviewsResponse, into value: inout HomeOverview,
    requestedKeys: [String: String]? = nil
  ) -> Bool {
    var needsOverviewReload = false
    let returnedByID = Dictionary(
      response.sessions.map { ($0.terminalSessionId, $0) },
      uniquingKeysWith: { _, latest in latest })
    for item in response.sessions {
      guard let index = value.sessions.firstIndex(where: { $0.id == item.terminalSessionId }) else { continue }
      if value.sessions[index].conversationKey == item.conversationKey {
        value.sessions[index].conversationPreview = item.conversationPreview
      } else if let expected = requestedKeys?[item.terminalSessionId],
        value.sessions[index].conversationKey == expected {
        // Overview still holds the pre-request key while Backend moved to a new conversation.
        value.sessions[index].conversationKey = item.conversationKey
        value.sessions[index].conversationPreview = item.conversationPreview
        needsOverviewReload = true
      }
    }
    if let requestedKeys {
      for (id, expected) in requestedKeys where returnedByID[id] == nil {
        guard let index = value.sessions.firstIndex(where: { $0.id == id }),
          value.sessions[index].conversationKey == expected else { continue }
        value.sessions[index].conversationKey = nil
        value.sessions[index].conversationPreview = nil
        needsOverviewReload = true
      }
    }
    return needsOverviewReload
  }

  static func applyMetadataChange(
    _ change: TerminalMetadataChange, value: UpdatedTerminal, into overview: inout HomeOverview
  ) {
    guard let index = overview.sessions.firstIndex(where: { $0.id == value.terminalSessionId }) else { return }
    switch change {
    case .pinned: overview.sessions[index].pinnedAt = value.pinnedAt
    case .done:
      overview.sessions[index].doneAt = value.doneAt
      if let revision = value.acknowledgedCompletionRevision {
        overview.sessions[index].acknowledgedCompletionRevision = max(
          overview.sessions[index].acknowledgedCompletionRevision ?? 0, revision)
      }
      if let completion = value.completionRevision {
        overview.sessions[index].completionRevision = max(
          overview.sessions[index].completionRevision ?? 0, completion)
      }
    case .project: overview.sessions[index].projectId = value.projectId
    case .alias:
      overview.sessions[index].alias = value.alias
      if let alias = value.alias { overview.sessions[index].title = alias }
    }
  }

  static func patch(_ batch: [TerminalEvent], into overview: inout HomeOverview) {
    for event in batch {
      guard let id = event.terminalSessionId,
        let index = overview.sessions.firstIndex(where: { $0.id == id })
      else { continue }
      if event.kind == "completion", let revision = event.payload.completionRevision {
        overview.sessions[index].completionRevision = max(
          overview.sessions[index].completionRevision ?? 0, revision)
        continue
      }
      if event.kind == "completion_acknowledged", let revision = event.payload.acknowledgedCompletionRevision {
        overview.sessions[index].acknowledgedCompletionRevision = max(
          overview.sessions[index].acknowledgedCompletionRevision ?? 0, revision)
        if let completion = event.payload.completionRevision {
          overview.sessions[index].completionRevision = max(overview.sessions[index].completionRevision ?? 0, completion)
        }
        continue
      }
      if event.kind == "terminal_session_done_changed" {
        overview.sessions[index].doneAt = event.payload.doneAt
        continue
      }
      guard let next = event.payload.next else { continue }
      if event.kind == "terminal_state_changed", let state = next.state {
        if state == "agent_running", overview.sessions[index].terminalState.state != "agent_running" {
          overview.sessions[index].conversationRevision = UUID().uuidString
        }
        overview.sessions[index].terminalState = TerminalState(state: state, agent: next.agent)
        let exited = overview.sessions[index].status == "exited"
        if overview.sessions[index].programStatus?.source != "osc" {
          let programState: String? = exited ? nil : [
            "agent_running": "working",
            "agent_starting": "starting",
            "agent_idle": "idle",
          ][state]
          overview.sessions[index].programStatus = programState.map {
            TerminalProgramStatus(state: $0, source: "hook", observedAt: nil, kind: nil)
          }
        }
        let labels = [
          "agent_running": ("running", "Agent Running"),
          "agent_starting": ("agent-starting", "Agent Starting"),
          "agent_idle": ("agent-idle", "Agent Idle"),
        ]
        let pair = exited ? ("exited", "Exited") : (labels[state] ?? ("idle", "Idle"))
        overview.sessions[index].displayStatus = pair.0
        overview.sessions[index].displayStatusLabel = pair.1
      } else if event.kind == "terminal_session_metadata_changed", let cwd = next.cwd {
        if overview.sessions[index].subtitle == event.payload.previous?.cwd {
          overview.sessions[index].subtitle = cwd
        }
        overview.sessions[index].cwd = cwd
        overview.sessions[index].activeCommand = next.activeCommand
      }
    }
  }
}
