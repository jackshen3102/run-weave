import Foundation

// Mirrors packages/shared/src/scheduled-tasks/{types,api}.ts. Backend owns scheduling.
struct ScheduledTaskSchedule: Codable, Hashable {
  var kind = "daily"
  var timezone = TimeZone.current.identifier
  var localTime: String? = "09:00"
  var weekdays: [Int]?
  var runAt: String?
  var everyMinutes: Int?
  var body: [String: Any] {
    var value: [String: Any] = ["kind": kind, "timezone": timezone]
    if kind == "once" {
      value["runAt"] = runAt ?? ""
    } else if kind == "interval" {
      value["everyMinutes"] = everyMinutes ?? 120
    } else {
      value["localTime"] = localTime ?? "09:00"
      if kind == "weekly" { value["weekdays"] = weekdays ?? [] }
    }
    return value
  }
  var label: String {
    let days = ["日", "一", "二", "三", "四", "五", "六"]
    let frequency: String
    switch kind {
    case "daily": frequency = "每天"
    case "weekdays": frequency = "工作日"
    case "weekly": frequency = "每周" + (weekdays ?? []).compactMap { days.indices.contains($0) ? days[$0] : nil }.joined(separator: "、")
    case "once": return "仅一次 · " + scheduledDate(runAt, timezone: timezone) + " · " + timezone
    case "interval":
      let minutes = everyMinutes ?? 120
      let every = minutes % 60 == 0 ? "每 \(minutes / 60) 小时" : "每 \(minutes) 分钟"
      return "\(every) · \(timezone)"
    default: frequency = kind
    }
    return "\(frequency) \(localTime ?? "") · \(timezone)"
  }
}
struct ScheduledMisfirePolicy: Codable, Equatable {
  var mode = "catch-up-latest"
  var maxDelaySeconds: Int? = 86400
  var body: [String: Any] {
    mode == "skip" ? ["mode": mode] : ["mode": mode, "maxDelaySeconds": maxDelaySeconds ?? 86400]
  }
  var label: String { mode == "skip" ? "错过就跳过" : "恢复后补最近一次（\((maxDelaySeconds ?? 86400) / 3600) 小时内）" }
}
struct ScheduledContinuationPolicy: Codable, Equatable { var mode: String }
struct ScheduledFallbackPolicy: Codable, Equatable {
  var mode: String
  var provider: String?
  var model: String?
  var effort: String?
  var body: [String: Any] {
    if mode == "disabled" { return ["mode": "disabled"] }
    var value: [String: Any] = ["mode": "custom", "provider": provider ?? "codex"]
    if let model, !model.isEmpty { value["model"] = model }
    if let effort, !effort.isEmpty { value["effort"] = effort }
    return value
  }
  static func summary(for config: ScheduledTaskConfig) -> String {
    guard let fallback = config.fallback else {
      if config.provider == "agy" { return "默认互备：codex · gpt-6.2-sol" }
      if config.provider == "codex" { return "默认互备：agy · gemini-4-neon-high" }
      return "无默认备选"
    }
    if fallback.mode == "disabled" { return "已关闭自动回退" }
    let modelText = (fallback.model?.isEmpty == false) ? fallback.model! : "默认"
    let effortText = (fallback.effort?.isEmpty == false) ? " (\(fallback.effort!))" : ""
    return "自定义：\(fallback.provider ?? "") · \(modelText)\(effortText)"
  }
}
struct ScheduledFallbackExecution: Decodable {
  let fromProvider: String
  let fromModel: String?
  let toProvider: String
  let toModel: String?
  let toEffort: String?
  let triggerCode: String
  let triggerReason: String
  let switchedAt: String
  var label: String {
    let from = fromProvider + (fromModel.map { " (\($0))" } ?? "")
    let to = toProvider + (toModel.map { " (\($0))" } ?? "")
    return "已自动回退：\(from) → \(to) · \(triggerCode)"
  }
}
struct ScheduledTaskConfig: Codable, Equatable {
  struct QuickInputOrigin: Codable, Equatable {
    let kind: String
    let quickInputId: String
    let projectId: String
    let projectName: String
    let worktreeName: String?
    let backgroundRuntime: String?
    var label: String { projectName + (worktreeName.map { " / " + $0 } ?? "") }
  }
  var name = ""
  var provider = "codex"
  var prompt = ""
  var model: String?
  var effort: String?
  /// Kept optional for backward-compatible decoding of legacy responses.
  var executionPolicy: String?
  var continuationPolicy: ScheduledContinuationPolicy?
  var fallback: ScheduledFallbackPolicy?
  var origin: QuickInputOrigin?
  var schedule = ScheduledTaskSchedule()
  var misfirePolicy = ScheduledMisfirePolicy()
  func body(editing: Bool) -> [String: Any] {
    var value: [String: Any] = ["name": name.trimmingCharacters(in: .whitespacesAndNewlines),
      "provider": provider, "prompt": prompt.trimmingCharacters(in: .whitespacesAndNewlines),
      "schedule": schedule.body, "misfirePolicy": misfirePolicy.body]
    if let continuationPolicy { value["continuationPolicy"] = ["mode": continuationPolicy.mode] }
    if let fallback { value["fallback"] = fallback.body }
    else if editing { value["fallback"] = NSNull() }
    for (key, field) in [("model", model), ("effort", effort)] {
      if let field, !field.isEmpty { value[key] = field }
      else if editing { value[key] = NSNull() }
    }
    return value
  }
}
struct ScheduledTaskRecord: Decodable, Identifiable {
  let id: String
  let revision: Int
  let enabled: Bool
  let nextRunAt: String?
  let deletedAt: String?
  let config: ScheduledTaskConfig
  enum CodingKeys: String, CodingKey { case id, revision, enabled, nextRunAt, deletedAt }
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    revision = try c.decode(Int.self, forKey: .revision)
    enabled = try c.decode(Bool.self, forKey: .enabled)
    nextRunAt = try c.decodeIfPresent(String.self, forKey: .nextRunAt)
    deletedAt = try c.decodeIfPresent(String.self, forKey: .deletedAt)
    config = try ScheduledTaskConfig(from: decoder)
  }
}
struct ScheduledTaskSource: Codable, Equatable, Hashable {
  let type: String
  let taskId: String
  let runId: String
}
struct ScheduledTerminalBinding: Decodable {
  let terminalSessionId: String
  let panelId: String
  let attachmentState: String
  let error: String?
}
struct ScheduledOpenResponse: Decodable {
  let terminalSessionId: String
  let panelId: String
  let attachmentState: String
  let projectId: String
  let error: String?
}
struct ScheduledExecutionContext: Decodable {
  let kind: String
  let cwd: String?
  let projectId: String?
}
struct ScheduledRun: Decodable, Identifiable {
  struct Recovery: Decodable { let action: String; let category: String; let evidence: String; let nextStep: String; let notBefore: String?; let confirmation: String? }
  struct Continuation: Decodable { let count: Int; let maxAttempts: Int; let nextAt: String?; let deadline: String?; let activeMs: Double; let recovery: Recovery?; let stopReason: String? }
  struct Attempt: Decodable, Identifiable {
    let id: String; let sequence: Int; let startedAt: String; let finishedAt: String?
    let summary: String?; let outcome: String?; let error: Failure?; let userReply: String?
  }
  let revision: Int?
  let resultRevision: Int?
  let outputCursor: String?
  struct ExecutionBudget: Decodable { let timeoutMs: Double; let maxOutputBytes: Double }
  let executionBudget: ExecutionBudget?
  let continuation: Continuation?
  let continuationInput: String?
  let attempts: [Attempt]?
  struct Dispatch: Decodable { let evaluatedAt: String; let latenessMs: Double; let catchUp: Bool; let coalescedFrom: String? }
  struct Failure: Decodable { let code: String; let message: String }
  struct Artifact: Decodable { let label: String; let kind: String; let url: String?; let text: String?; let fileRef: String? }
  struct Thread: Decodable { let provider: String; let threadId: String }
  let id: String
  let taskId: String
  let taskRevision: Int
  let snapshot: ScheduledTaskConfig
  let trigger: String
  let scheduledFor: String
  let dispatch: Dispatch?
  let status: String
  let startedAt: String?
  let finishedAt: String?
  let archivedAt: String?
  let summary: String?
  let outcome: String?
  let fallbackExecution: ScheduledFallbackExecution?
  let error: Failure?
  let artifacts: [Artifact]
  let executionContext: ScheduledExecutionContext
  let threadRef: Thread?
  let recoverable: Bool
  let terminalBinding: ScheduledTerminalBinding?
  var replyUnavailable: String? {
    if archivedAt != nil { return "本次运行已移至历史。" }
    if terminalBinding != nil { return "原会话已由终端接管，后台不会同时启动第二个执行器。" }
    if threadRef == nil { return "没有可恢复的原会话，无法在后台继续。" }
    if !["failed", "cancelled"].contains(status) { return "本次运行不在等待回复或重试的状态。" }
    if let budget = executionBudget, (continuation?.activeMs ?? 0) >= budget.timeoutMs || (Double(outputCursor ?? "0") ?? 0) >= budget.maxOutputBytes { return "本次运行的累计执行或输出额度已用完。" }
    return nil
  }
  var waitingContinuation: Bool { status == "waiting" && continuation?.nextAt != nil }
  var stopUnconfirmed: Bool { status == "stopping" && terminalBinding?.error == "provider_stop_unconfirmed" }
  var active: Bool { ["queued", "running", "stopping"].contains(status) || waitingContinuation }
  var needsAttention: Bool { !active && (outcome == "blocked" || outcome == "failed" || status == "failed" || status == "waiting") }
  var canArchive: Bool { snapshot.origin?.kind == "quick-input" && ["completed", "failed", "cancelled", "skipped"].contains(status) && archivedAt == nil }
  var canOpen: Bool { (!active || waitingContinuation) && recoverable && threadRef != nil }
  var hasRetainedTerminal: Bool { canOpen && terminalBinding?.attachmentState == "ready" }
  var runtimeLabel: String { snapshot.origin?.backgroundRuntime == "terminal" ? "临时终端" : "纯后台" }
  var statusLabel: String {
    if waitingContinuation { return "等待自动继续" }
    if status == "running", (continuation?.count ?? 0) > 0 { return "继续处理中" }
    if needsAttention, terminalBinding?.attachmentState == "ready" {
      return error?.code == "provider_terminal_taken_over" ? "已接管终端" : "执行受阻 · 终端已保留"
    }
    if outcome == "blocked" { return "执行受阻" }
    if outcome == "failed" { return "执行失败" }
    if status == "completed" { return outcome == "succeeded" ? "已完成" : "运行已结束" }
    return ["queued": "排队中", "running": "运行中", "stopping": "停止中", "waiting": "等待处理",
      "failed": "失败", "cancelled": "已停止", "skipped": "已跳过"][status] ?? status
  }
}
struct ScheduledPage<T: Decodable>: Decodable { let items: [T]; let nextCursor: String? }
struct ScheduledCapabilities: Decodable {
  let taskContextVersion: Int?
  struct Provider: Decodable, Identifiable {
    let provider: String; let available: Bool; let reason: String?; let continuation: Bool?
    var id: String { provider }
  }
  let enabled: Bool
  let reason: String?
  let providers: [Provider]
}
struct ScheduledPreview: Decodable { let now: String; let occurrences: [String] }
struct ScheduledOutput: Decodable { let text: String; let nextCursor: String; let hasMore: Bool }
struct ScheduledProjectContext: Decodable, Identifiable {
  let projectId: String; let parentProjectId: String; let name: String; let isPrimary: Bool; let availability: String
  let path: String?
  var id: String { projectId }
}
struct ScheduledModelSettings: Decodable {
  struct Model: Decodable, Identifiable { let id: String; let label: String; let reasoningEfforts: [String]; let defaultReasoningEffort: String? }
  struct Catalog: Decodable { let availability: String; let models: [Model] }
  let catalogs: [String: Catalog]
}
struct ScheduledFailure: Error, Decodable, LocalizedError {
  let code: String
  let message: String
  var errorDescription: String? {
    switch code {
    case "revision_conflict": return "任务已在其他端修改，请加载最新配置后重新编辑。当前草稿已保留。"
    case "terminal_repurposed": return "原终端已用于另一个对话。"
    case "busy", "task_busy": return "此任务已有未结束的运行。"
    default: return message
    }
  }
}
func scheduledDate(_ value: String?, timezone: String? = nil) -> String {
  guard let value, let date = scheduledParseDate(value) else { return "—" }
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "zh_CN")
  formatter.timeZone = timezone.flatMap(TimeZone.init(identifier:)) ?? .current
  formatter.dateFormat = "MM-dd HH:mm:ss"
  return formatter.string(from: date)
}
func scheduledParseDate(_ value: String) -> Date? {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let date = formatter.date(from: value) { return date }
  formatter.formatOptions = [.withInternetDateTime]
  return formatter.date(from: value)
}
