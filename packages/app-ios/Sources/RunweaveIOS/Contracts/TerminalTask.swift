import Foundation

// Source: packages/shared/src/terminal/task.ts

struct TerminalTaskListResponse: Decodable, Equatable {
  let tasks: [TerminalTask]
}

struct TerminalTaskReplyLocator: Codable, Equatable {
  let panelId: String?
  let tmuxPaneId: String?

  init(panelId: String? = nil, tmuxPaneId: String? = nil) {
    self.panelId = panelId
    self.tmuxPaneId = tmuxPaneId
  }

  var dictionary: [String: Any] {
    var result: [String: Any] = [:]
    if let panelId, !panelId.isEmpty { result["panelId"] = panelId }
    if let tmuxPaneId, !tmuxPaneId.isEmpty { result["tmuxPaneId"] = tmuxPaneId }
    return result
  }
}

struct TerminalTaskSourceReplyTarget: Codable, Equatable {
  let panelId: String?
  let threadId: String
}

struct TaskDispatchCommandAction: Codable, Equatable {
  let command: String
  let exitCode: Int?
  let failedExcerpt: String?
  let outputExcerpt: String?
}

struct TaskDispatchReceiptError: Codable, Equatable {
  let code: String
  let message: String
}

struct TaskDispatchReceiptGit: Codable, Equatable {
  let branch: String?
  let headCommit: String?
  let workspaceDirtyFilesCount: Int
}

struct TaskDispatchReceiptActions: Codable, Equatable {
  let editedFiles: [String]
  let commands: [TaskDispatchCommandAction]
}

struct TaskDispatchReceiptSummary: Codable, Equatable {
  let outcome: String
  let error: TaskDispatchReceiptError?
  let git: TaskDispatchReceiptGit
  let actions: TaskDispatchReceiptActions
  let actionsStatus: String?
  let needsDecision: Bool
  let finalSummary: String?
  let receiptPath: String
  let completedAt: String

  static let failureOutcomes: Set<String> = [
    "startup_failed",
    "dispatch_failed",
    "execution_failed",
    "turn_failed",
  ]

  var isFailure: Bool { Self.failureOutcomes.contains(outcome) }

  var outcomeLabel: String {
    switch outcome {
    case "completed": return "已完成"
    case "turn_failed": return "执行轮次失败"
    case "startup_failed": return "启动失败"
    case "dispatch_failed": return "派发失败"
    case "execution_failed": return "执行失败"
    default: return outcome
    }
  }
}

struct TaskDispatchSourceDelivery: Codable, Equatable {
  let state: String
  let manualReason: String?
  let attemptedAt: String?
  let deliveredAt: String?
  let receipt: TaskDispatchReceiptSummary?

  var manualReasonLabel: String {
    switch manualReason {
    case "parent_had_input": return "父终端有新输入"
    case "parent_target_changed": return "父会话目标已变化"
    case "parent_deleted": return "父终端已关闭"
    case "child_human_control": return "子终端已人工接管"
    case "interrupted_or_closed": return "子任务已中断或关闭"
    case "backend_restarted": return "后端重启恢复"
    case "delivery_unknown": return "投递状态不确定"
    case let other?: return other
    case nil: return "需手动查看"
    }
  }
}

struct TerminalTaskDispatch: Codable, Equatable, Identifiable {
  let dispatchId: String
  let text: String
  let wireText: String
  let delivery: String
  let status: String
  let sentAt: String?
  let createdAt: String?
  let turnId: String?
  let turnStatus: String?
  let verifyCommands: [String]?
  let briefPath: String?
  let sourceDelivery: TaskDispatchSourceDelivery?
  let error: String?

  var id: String { dispatchId }
  var isFailed: Bool { sourceDelivery?.receipt?.isFailure == true }
}

struct TerminalTaskReview: Codable, Equatable, Identifiable {
  let reviewId: String
  let dispatchId: String
  let outcome: String
  let summary: String
  let evidence: [String]
  let createdAt: String

  var id: String { reviewId }
}

struct TerminalTask: Codable, Equatable, Identifiable {
  let taskId: String
  let projectId: String
  let cwd: String
  let goal: String
  let sourceTerminalSessionId: String?
  let trajectoryId: String?
  let parentSpanId: String?
  let deliverToSource: Bool?
  let sourceReplyTarget: TerminalTaskSourceReplyTarget?
  let idleRecycleAt: String?
  let terminalSessionId: String?
  let terminalSessionAlive: Bool?
  let panelId: String?
  let provider: String
  let profileId: String?
  let model: String?
  let reasoningEffort: String?
  let threadId: String?
  let launchOperationId: String?
  let phase: String
  let control: String
  let controlReason: String
  let revision: Int
  let createdAt: String
  let updatedAt: String
  let dispatches: [TerminalTaskDispatch]
  let reviews: [TerminalTaskReview]
  let interruptRequestedAt: String?
  let error: String?

  var id: String { taskId }
  var isDeliverToSource: Bool { deliverToSource == true }
  var isHumanControlled: Bool { control == "human" }
  var latestDispatch: TerminalTaskDispatch? { dispatches.last }

  var isRunningPhase: Bool {
    phase == "creating" || phase == "created" || phase == "starting"
  }

  func isRunning(terminal: HomeTerminal?) -> Bool {
    if isRunningPhase { return true }
    if let latest = latestDispatch,
      latest.status == "queued" || latest.sourceDelivery?.state == "not_ready"
    {
      return true
    }
    if let state = terminal?.terminalState.state {
      return state == "agent_running" || state == "agent_starting"
    }
    return false
  }
}

struct TaskDispatchReceiptDetail: Codable, Equatable {
  let taskId: String
  let dispatchId: String
  let provider: String
  let goal: String
  let cwd: String
  let sourceTerminalSessionId: String?
  let terminalSessionId: String?
  let turnId: String?
  let briefPath: String?
  let gitNote: String
  let summary: TaskDispatchReceiptSummary
  let actionsDigest: String
  let readFiles: [String]
  let finalReply: String?
  let deliveryText: String
}

struct DeliverTaskDispatchNowResponse: Codable, Equatable {
  let task: TerminalTask
  let dispatch: TerminalTaskDispatch
}

struct ExpectedChildSubtaskSnapshot: Codable, Equatable, Hashable {
  let taskId: String
  let terminalSessionId: String
  let control: String

  var dictionary: [String: Any] {
    [
      "taskId": taskId,
      "terminalSessionId": terminalSessionId,
      "control": control,
    ]
  }
}

struct CloseTerminalSessionChildSummary: Codable, Equatable, Hashable, Identifiable {
  let taskId: String
  let terminalSessionId: String
  let control: String
  let goal: String
  let phase: String

  var id: String { taskId }
  var isHumanControlled: Bool { control == "human" }
  var expectedSnapshot: ExpectedChildSubtaskSnapshot {
    ExpectedChildSubtaskSnapshot(
      taskId: taskId,
      terminalSessionId: terminalSessionId,
      control: control
    )
  }
}

struct CloseTerminalSessionResponse: Codable, Equatable {
  let closedSessionIds: [String]
  let unboundTaskIds: [String]
}

struct CreateSubtaskRequest: Equatable {
  let taskId: String
  let projectId: String
  let cwd: String
  let goal: String
  let sourceTerminalSessionId: String
  let provider: String?
  let profileId: String?
  let model: String?
  let reasoningEffort: String?
  let replyTo: TerminalTaskReplyLocator?
  let dispatchId: String
  let dispatchText: String
  let verifyCommands: [String]

  var body: [String: Any] {
    var payload: [String: Any] = [
      "taskId": taskId,
      "projectId": projectId,
      "cwd": cwd,
      "goal": goal,
      "sourceTerminalSessionId": sourceTerminalSessionId,
      "deliverToSource": true,
    ]
    if let provider, !provider.isEmpty { payload["provider"] = provider }
    if let profileId, !profileId.isEmpty { payload["profileId"] = profileId }
    if let model, !model.isEmpty { payload["model"] = model }
    if let reasoningEffort, !reasoningEffort.isEmpty { payload["reasoningEffort"] = reasoningEffort }
    if let replyTo {
      let locator = replyTo.dictionary
      if !locator.isEmpty { payload["replyTo"] = locator }
    }
    var initialDispatch: [String: Any] = [
      "dispatchId": dispatchId,
      "text": dispatchText,
    ]
    if !verifyCommands.isEmpty {
      initialDispatch["verifyCommands"] = verifyCommands
    }
    payload["initialDispatch"] = initialDispatch
    return payload
  }
}

struct TerminalTaskFailure: Error, LocalizedError, Equatable {
  let statusCode: Int
  let code: String?
  let message: String
  let currentChildren: [CloseTerminalSessionChildSummary]?

  private struct Body: Decodable {
    let code: String?
    let message: String?
    let currentChildren: [CloseTerminalSessionChildSummary]?
  }

  static func decode(status: Int, data: Data) -> Error? {
    guard status != 401,
      let body = try? JSONDecoder().decode(Body.self, from: data),
      let message = body.message, !message.isEmpty
    else { return nil }
    return Self(
      statusCode: status,
      code: body.code,
      message: message,
      currentChildren: body.currentChildren
    )
  }

  var isChildSubtasksChanged: Bool {
    statusCode == 409 && code == "child_subtasks_changed"
  }

  var isDuplicateDeliveryConfirmationRequired: Bool {
    statusCode == 409 && code == "duplicate_delivery_confirmation_required"
  }

  var isParentBusy: Bool {
    statusCode == 409 && code == "parent_busy"
  }

  var isSessionNotFound: Bool {
    statusCode == 404 && code == "session_not_found"
  }

  var isUnsupportedCloseRoute: Bool {
    (statusCode == 404 && code != "session_not_found")
      || statusCode == 405
      || statusCode == 501
      || (statusCode == 503 && code == "terminal_task_unavailable")
  }

  var errorDescription: String? { message }
}
