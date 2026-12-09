import Foundation

enum SessionMetricsFormatting {
  static let contextHandoffThreshold = 0.75

  static func formatCompactTokens(_ tokens: Double) -> String {
    guard tokens.isFinite, tokens >= 0 else { return "0" }
    if tokens < 1_000 { return String(Int(tokens.rounded())) }
    if tokens < 1_000_000 { return "\(Int((tokens / 1_000).rounded()))k" }
    return String(format: "%.1fM", tokens / 1_000_000)
  }

  static func formatIntegerTokens(_ tokens: Double) -> String {
    guard tokens.isFinite, tokens >= 0 else { return "0" }
    return Int(tokens.rounded()).formatted(.number)
  }

  static func formatTurnElapsed(_ elapsedMs: Double) -> String {
    guard elapsedMs.isFinite, elapsedMs >= 0 else { return "0ms" }
    if elapsedMs < 1_000 { return "\(Int(elapsedMs.rounded()))ms" }
    if elapsedMs < 60_000 { return String(format: "%.1fs", elapsedMs / 1_000) }
    let totalSeconds = Int((elapsedMs / 1_000).rounded())
    let mins = totalSeconds / 60
    let secs = totalSeconds % 60
    return secs > 0 ? "\(mins)m \(secs)s" : "\(mins)m"
  }

  static func providerLabel(_ provider: String?) -> String {
    switch provider {
    case "codex": return "Codex"
    case "agy": return "AGY"
    default:
      let trimmed = provider?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return trimmed.isEmpty ? "Agent" : trimmed
    }
  }

  static func targetAnchor(targetLabel: String?, threadID: String?) -> String? {
    let label = targetLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
    let shortThread: String? = threadID
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .flatMap { $0.isEmpty ? nil : String($0.prefix(8)) }
    let parts = [label?.isEmpty == false ? label : nil, shortThread].compactMap { $0 }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  static func parseConversationKey(
    _ key: String?
  ) -> (provider: String, threadID: String, panelID: String?)? {
    guard let key,
      let firstColon = key.firstIndex(of: ":"),
      let lastColon = key.lastIndex(of: ":"),
      firstColon < lastColon
    else { return nil }
    let provider = String(key[..<firstColon])
    let threadStart = key.index(after: firstColon)
    let threadID = String(key[threadStart..<lastColon])
    let panelStart = key.index(after: lastColon)
    let panelRaw = String(key[panelStart...])
    guard !provider.isEmpty, !threadID.isEmpty else { return nil }
    return (provider, threadID, panelRaw.isEmpty ? nil : panelRaw)
  }
}

extension TerminalConversation.SessionMetrics {
  private var finiteContextTokens: Double? {
    guard let value = latestContextTokens, value.isFinite, value >= 0 else { return nil }
    return value
  }

  private var finiteWindowLimit: Double? {
    guard let value = contextWindowLimit, value.isFinite, value > 0 else { return nil }
    return value
  }

  private var validCacheHitRatio: Double? {
    guard let value = cacheHitRatio, (0...1).contains(value) else { return nil }
    return value
  }

  private var finiteTotalOutputTokens: Double? {
    guard let value = totalOutputTokens, value.isFinite, value >= 0 else { return nil }
    return value
  }

  private var finiteLastTurnElapsedMs: Double? {
    guard let value = lastTurnElapsedMs, value.isFinite, value >= 0 else { return nil }
    return value
  }

  var hasAnyValue: Bool {
    finiteContextTokens != nil
      || validCacheHitRatio != nil
      || finiteTotalOutputTokens != nil
      || finiteLastTurnElapsedMs != nil
  }

  var contextRatio: Double? {
    guard let tokens = finiteContextTokens, let limit = finiteWindowLimit else { return nil }
    return tokens / limit
  }

  var contextPercent: Int? {
    guard let ratio = contextRatio else { return nil }
    return min(999, max(0, Int((ratio * 100).rounded())))
  }

  var nearLimit: Bool {
    guard let ratio = contextRatio else { return false }
    return ratio >= SessionMetricsFormatting.contextHandoffThreshold
  }

  var cachePercentText: String? {
    guard let ratio = validCacheHitRatio else { return nil }
    let nearFullCacheRatio = 0.9999
    let format = FloatingPointFormatStyle<Double>.Percent().precision(.fractionLength(0...2))
    if ratio > nearFullCacheRatio, ratio < 1 {
      return ">\(nearFullCacheRatio.formatted(format))"
    }
    return ratio.formatted(format)
  }

  var contextUsageDetailText: String? {
    guard let tokens = finiteContextTokens else { return nil }
    let formattedUsed = SessionMetricsFormatting.formatIntegerTokens(tokens)
    if let limit = finiteWindowLimit, let percent = contextPercent {
      let formattedLimit = SessionMetricsFormatting.formatIntegerTokens(limit)
      return "\(formattedUsed) / \(formattedLimit) (\(percent)%)"
    }
    return "\(formattedUsed) tokens"
  }

  var totalOutputDetailText: String? {
    finiteTotalOutputTokens.map(SessionMetricsFormatting.formatIntegerTokens)
  }

  var lastTurnElapsedDetailText: String? {
    finiteLastTurnElapsedMs.map(SessionMetricsFormatting.formatTurnElapsed)
  }

  var trimmedModel: String? {
    guard let value = model?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
      return nil
    }
    return value
  }

  func summaryText(compact: Bool) -> String? {
    guard hasAnyValue else { return nil }
    var parts: [String] = []
    if let percent = contextPercent {
      parts.append("\(percent)% ctx")
    } else if let tokens = finiteContextTokens {
      parts.append("\(SessionMetricsFormatting.formatCompactTokens(tokens)) ctx")
    }
    if let cache = cachePercentText {
      parts.append("缓存 \(cache)")
    }
    if !compact, let elapsed = finiteLastTurnElapsedMs {
      parts.append(SessionMetricsFormatting.formatTurnElapsed(elapsed))
    }
    if parts.isEmpty, let output = finiteTotalOutputTokens {
      parts.append("输出 \(SessionMetricsFormatting.formatCompactTokens(output))")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

extension TerminalConversation.TurnMetrics {
  var inlineSummary: String? {
    let validInput = inputTokens.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    let validOutput = outputTokens.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    let validElapsed = elapsedMs.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil }
    guard validInput != nil || validElapsed != nil else { return nil }
    var parts: [String] = []
    if let validInput {
      parts.append("\(SessionMetricsFormatting.formatCompactTokens(validInput)) ctx")
    }
    if let validOutput {
      parts.append("↑\(SessionMetricsFormatting.formatCompactTokens(validOutput))")
    }
    if let validElapsed {
      parts.append(SessionMetricsFormatting.formatTurnElapsed(validElapsed))
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}
