import Foundation

extension APIClient {
  func dailyOverview(windowHours: Int = 24) async throws -> DailyOverviewResponse {
    try await authorized(
      "/api/daily-overview?windowHours=\(windowHours)",
      requestTimeout: 20
    )
  }

  func triggerDailyOverviewAnalysis(windowHours: Int = 24) async throws -> DailyAiAnalysisSnapshot {
    try await authorized(
      "/api/daily-overview/analyze",
      method: "POST",
      body: ["windowHours": windowHours],
      retryUnauthorized: false,
      requestTimeout: 20
    )
  }
}
