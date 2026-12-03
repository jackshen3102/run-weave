import Foundation

struct TerminalConversation: Decodable {
  struct Target: Decodable, Equatable {
    let terminalSessionId: String
    let panelId: String?
    let threadId: String
    let provider: String
  }
  struct TurnMetrics: Decodable, Equatable {
    let model: String?
    let elapsedMs: Double?
    let inputTokens: Double?
    let cacheReadTokens: Double?
    let outputTokens: Double?
  }
  struct SessionMetrics: Decodable, Equatable {
    let model: String?
    let latestContextTokens: Double?
    let contextWindowLimit: Double?
    let cacheHitRatio: Double?
    let totalOutputTokens: Double?
    let lastTurnElapsedMs: Double?
  }
  struct Message: Decodable, Identifiable, Equatable {
    let id: String
    let role: String
    let text: String
    let createdAt: String?
  }
  struct Turn: Decodable, Identifiable, Equatable {
    let id: String
    let messages: [Message]
    let metrics: TurnMetrics?
  }
  let target: Target?
  let availability: String
  let readAt: String
  let partial: Bool
  let turns: [Turn]
  let sessionMetrics: SessionMetrics?
}

struct TerminalConversationFailure: Decodable, LocalizedError {
  let code: String
  let message: String
  var errorDescription: String? { message }
}
