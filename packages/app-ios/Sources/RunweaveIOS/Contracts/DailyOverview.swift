import Foundation

// Mirrors @runweave/shared/daily-overview.
struct DailyAiAnomalyTarget: Codable, Equatable {
  let kind: String
  let taskId: String?
  let runId: String?
  let issueId: String?
  let suijiTab: String?
}

struct DailyAiAnomalyItem: Codable, Identifiable, Equatable {
  let id: String
  let kind: String
  let title: String
  let summary: String
  let baselineEvidence: String
  let target: DailyAiAnomalyTarget
}

struct DailyAiAnalysisSnapshot: Codable, Equatable {
  let status: String
  let generatedAt: String?
  let trigger: String?
  let verdict: String?
  let headline: String?
  let anomalies: [DailyAiAnomalyItem]
  let errorMessage: String?
}

struct DailyAbnormalTaskRun: Codable, Equatable {
  let runId: String
  let status: String
  let outcome: String?
  let scheduledFor: String
  let startedAt: String?
  let finishedAt: String?
  let durationMs: Int?
  let latenessMs: Int?
  let summary: String?
  let errorMessage: String?
  let recoverable: Bool
}

struct DailyAbnormalTaskItem: Codable, Identifiable, Equatable {
  let taskId: String
  let name: String
  let provider: String
  let schedule: ScheduledTaskSchedule
  let run: DailyAbnormalTaskRun

  var id: String { taskId }

  var badgeText: String {
    if run.outcome == "blocked" || run.status == "waiting" {
      return "受阻"
    }
    if run.status == "skipped" {
      return "已跳过"
    }
    return "失败"
  }
}

struct DailyOpenQualityIssue: Codable, Identifiable, Equatable {
  let issueId: String
  let status: String
  let attribution: String
  let summary: String
  let impact: String
  let nextAction: String
  let lastAt: String

  var id: String { issueId }
}

struct DailyQualityAnomalies: Codable, Equatable {
  let storageFull: Bool
  let openIssues: [DailyOpenQualityIssue]
}

struct DailyFilteredNormalCounts: Codable, Equatable {
  let succeededTaskCount: Int
  let totalEnabledTaskCount: Int
  let closedOrObservingQualityCount: Int
}

struct DailyOverviewResponse: Codable, Equatable {
  let protocolVersion: Int
  let generatedAt: String
  let windowHours: Int
  let filteredNormalCounts: DailyFilteredNormalCounts
  let aiAnalysis: DailyAiAnalysisSnapshot
  let abnormalTasks: [DailyAbnormalTaskItem]
  let qualityAnomalies: DailyQualityAnomalies

  var totalAnomalyCount: Int {
    aiAnalysis.anomalies.count
      + abnormalTasks.count
      + qualityAnomalies.openIssues.count
      + (qualityAnomalies.storageFull ? 1 : 0)
  }
}
