import Foundation

/// Mirrors packages/shared/src/task-contract/*.ts for lightweight read-only display on iOS.
enum TaskVerdictStatus: String, Codable {
  case succeeded, partial, needsClarification = "needs_clarification", incomplete

  var label: String {
    switch self {
    case .succeeded: return "成功"
    case .partial: return "部分完成"
    case .needsClarification: return "需要澄清"
    case .incomplete: return "未完成"
    }
  }
}

enum TaskLoopAction: String, Codable {
  case stop, `continue`, wait, needsHuman = "needs_human"

  var label: String {
    switch self {
    case .stop: return "已停止"
    case .continue: return "自动续接"
    case .wait: return "等待后台"
    case .needsHuman: return "等待人工"
    }
  }
}

enum TaskEvidenceLevel: String, Codable {
  case selfReport = "self_report"
  case observedAction = "observed_action"
  case verifiedArtifact = "verified_artifact"
  case externalCheck = "external_check"

  var label: String {
    switch self {
    case .selfReport: return "口头自述"
    case .observedAction: return "客观动作"
    case .verifiedArtifact: return "交付物快照"
    case .externalCheck: return "外部检查"
    }
  }
}

struct TaskContract: Codable {
  struct ForbiddenAction: Codable {
    let code: String?
    let description: String
  }

  struct AcceptanceCriterion: Codable, Identifiable {
    let id: String
    let text: String
    let required: Bool
    let minimumEvidence: TaskEvidenceLevel
    let verificationCommandHints: [String]?
    let sourceMessageIds: [String]?
  }

  let version: Int?
  let objective: String
  let inputs: [String]?
  let allowedActions: [String]?
  let forbiddenActions: [ForbiddenAction]?
  let expectedOutputs: [String]?
  let acceptanceCriteria: [AcceptanceCriterion]?
  let failureExits: [String]?
  let sourceMessageIds: [String]?
  let createdAt: String?
}

struct TaskEvidenceItem: Codable, Identifiable {
  let id: String
  let kind: String
  let level: TaskEvidenceLevel
  let available: Bool
  let availabilityReason: String?
  let sourceMessageId: String?
  let filePath: String?
  let command: String?
  let exitCode: Int?
  let failedExcerpt: String?
  let reference: String?
  let summary: String
}

struct TaskEvidenceBundle: Codable {
  let version: Int?
  let provider: String?
  let turnActionsAvailable: Bool?
  let windowTurnCount: Int?
  let items: [TaskEvidenceItem]?
  let omittedDeliverablesCount: Int?
  let omittedActionsCount: Int?
  let collectedAt: String?
}

struct TaskCriterionVerdict: Codable {
  let criterionId: String?
  let text: String
  let required: Bool?
  let minimumEvidence: TaskEvidenceLevel?
  let state: String
  let downgradedFrom: String?
  let highestEvidenceLevel: TaskEvidenceLevel?
  let sourceMessageIds: [String]?
  let evidenceIds: [String]?
  let note: String

  var stateLabel: String {
    switch state {
    case "verified": return "已验证"
    case "reported_only": return "仅口头汇报"
    case "pending": return "未完成"
    case "failed": return "失败"
    case "waived": return "用户已豁免"
    default: return "待核对"
    }
  }
}

struct TaskViolation: Codable {
  let forbiddenCode: String
  let detectedBy: String?
  let evidenceId: String?
  let detail: String
}

/// Decodes both TaskVerdictSummary (watch/page responses) and full TaskVerdict (detail responses).
struct TaskVerdictPayload: Codable {
  struct Progress: Codable {
    let previousDecisionId: String?
    let state: String
    let note: String?
    let summary: String?
    let alternativePath: String?
  }

  let version: Int?
  let status: TaskVerdictStatus
  let loopAction: TaskLoopAction
  let exitReason: String?
  let coverage: String?
  let criteria: [TaskCriterionVerdict]?
  let violations: [TaskViolation]?
  let blockingMissingEvidence: [String]?
  let advisoryNotes: [String]?
  let clarificationQuestions: [String]?
  let progress: Progress?
  let summary: String?

  // Summary-only counters
  let violationCount: Int?
  let blockingGapCount: Int?
  let advisoryNoteCount: Int?

  var effectiveViolationCount: Int { violationCount ?? violations?.count ?? 0 }
  var effectiveBlockingGapCount: Int { blockingGapCount ?? blockingMissingEvidence?.count ?? 0 }
  var effectiveAdvisoryNoteCount: Int { advisoryNoteCount ?? advisoryNotes?.count ?? 0 }
}
