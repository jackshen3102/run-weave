import Foundation

struct TerminalTaskService {
  let api: APIClient

  func listSubtasks(
    sourceTerminalSessionId: String? = nil,
    deliverToSource: Bool? = true
  ) async throws -> [TerminalTask] {
    var components = URLComponents()
    var items: [URLQueryItem] = []
    if let sourceTerminalSessionId, !sourceTerminalSessionId.isEmpty {
      items.append(URLQueryItem(name: "sourceTerminalSessionId", value: sourceTerminalSessionId))
    }
    if let deliverToSource {
      items.append(URLQueryItem(name: "deliverToSource", value: deliverToSource ? "true" : "false"))
    }
    if !items.isEmpty {
      components.queryItems = items
    }
    let suffix = components.percentEncodedQuery.map { "?\($0)" } ?? ""
    let response: TerminalTaskListResponse = try await api.authorized(
      "/api/terminal/tasks\(suffix)",
      decodeError: TerminalTaskFailure.decode
    )
    return response.tasks
  }

  /// Resolves the live active tmux panel right before creating a subtask so multi-panel parents
  /// never fail with 409 source_panel_unavailable. Returns nil for non-tmux sessions.
  func resolveActivePanelID(terminalID: String) async throws -> String? {
    do {
      let workspace = try await api.terminalPanels(id: terminalID)
      guard workspace.terminalSessionId == terminalID,
        !workspace.activePanelId.isEmpty,
        workspace.panels.contains(where: { $0.panelId == workspace.activePanelId })
      else { return nil }
      return workspace.activePanelId
    } catch {
      if error is CancellationError || Task.isCancelled { throw error }
      return nil
    }
  }

  func profiles() async throws -> AgentProfilesResponse {
    try await api.authorized("/api/agent-profiles")
  }

  func createSubtask(_ request: CreateSubtaskRequest) async throws -> TerminalTask {
    try await api.authorized(
      "/api/terminal/tasks",
      method: "POST",
      body: request.body,
      retryUnauthorized: false,
      decodeError: TerminalTaskFailure.decode
    )
  }

  func receiptDetail(taskID: String, dispatchID: String) async throws -> TaskDispatchReceiptDetail {
    try await api.authorized(
      "/api/terminal/tasks/\(APIClient.pathComponent(taskID))/dispatches/\(APIClient.pathComponent(dispatchID))/receipt",
      decodeError: TerminalTaskFailure.decode
    )
  }

  func deliverDispatchNow(
    taskID: String,
    dispatchID: String,
    confirmPotentialDuplicate: Bool = false,
    replyTo: TerminalTaskReplyLocator? = nil
  ) async throws -> DeliverTaskDispatchNowResponse {
    var body: [String: Any] = [:]
    if confirmPotentialDuplicate {
      body["confirmPotentialDuplicate"] = true
    }
    if let replyTo {
      let locator = replyTo.dictionary
      if !locator.isEmpty { body["replyTo"] = locator }
    }
    return try await api.authorized(
      "/api/terminal/tasks/\(APIClient.pathComponent(taskID))/dispatches/\(APIClient.pathComponent(dispatchID))/deliver-now",
      method: "POST",
      body: body,
      retryUnauthorized: false,
      decodeError: TerminalTaskFailure.decode
    )
  }

  func closeParentSession(
    terminalID: String,
    childSubtasks: String,
    expectedChildren: [ExpectedChildSubtaskSnapshot]
  ) async throws -> CloseTerminalSessionResponse {
    try await api.authorized(
      "/api/terminal/session/\(APIClient.pathComponent(terminalID))/close",
      method: "POST",
      body: [
        "childSubtasks": childSubtasks,
        "expectedChildren": expectedChildren.map(\.dictionary),
      ],
      retryUnauthorized: false,
      decodeError: TerminalTaskFailure.decode
    )
  }
}
