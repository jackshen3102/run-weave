import Foundation

enum QuotaPaceState: String {
  case ahead
  case on
  case under

  var label: String {
    switch self {
    case .ahead: return "消耗偏快"
    case .on: return "进度均衡"
    case .under: return "余量充裕"
    }
  }
}

enum QuotaForecastTone: String {
  case ok
  case warn
  case danger
}

struct QuotaWindowPaceInfo {
  let remainingPercent: Double
  let evenPaceRemainingPercent: Double?
  let pace: QuotaPaceState?
  let projectedExhaustedAtSec: Double?
  let projectedRemainingAtResetPercent: Int?
  let forecastTone: QuotaForecastTone?
}

/// Mirrors shared/app-server/codex-quota. Reset timestamps are Unix seconds.
struct CodexQuotaSnapshot: Decodable {
  let protocolVersion: Int
  let status: String
  let observedAt: String?
  let sampleAgeMs: Double?
  let weekly: Window?
  let shortWindow: Window?

  struct Window: Decodable {
    let usedPercent: Double
    let windowDurationMins: Double
    let resetsAt: Double?
    var remaining: Double { max(0, min(100, 100 - usedPercent)) }

    func paceInfo(
      at date: Date = .now,
      observedAt: Date? = nil,
      stale: Bool = false
    ) -> QuotaWindowPaceInfo {
      let rem = remaining
      guard let resetsAt, resetsAt.isFinite, resetsAt > 0,
        windowDurationMins > 0, windowDurationMins.isFinite
      else {
        return QuotaWindowPaceInfo(
          remainingPercent: rem,
          evenPaceRemainingPercent: nil,
          pace: nil,
          projectedExhaustedAtSec: nil,
          projectedRemainingAtResetPercent: nil,
          forecastTone: nil
        )
      }
      let durationSec = windowDurationMins * 60
      let nowSec = date.timeIntervalSince1970
      let remainingTimeSec = resetsAt - nowSec
      guard remainingTimeSec > 0, remainingTimeSec <= durationSec else {
        return QuotaWindowPaceInfo(
          remainingPercent: rem,
          evenPaceRemainingPercent: nil,
          pace: nil,
          projectedExhaustedAtSec: nil,
          projectedRemainingAtResetPercent: nil,
          forecastTone: nil
        )
      }
      let elapsedFraction = max(0, min(1, (durationSec - remainingTimeSec) / durationSec))
      let evenPaceRemaining = max(0, min(100, (1 - elapsedFraction) * 100))
      let delta = usedPercent - elapsedFraction * 100
      let pace: QuotaPaceState = delta > 5 ? .ahead : (delta < -5 ? .under : .on)

      if stale {
        return QuotaWindowPaceInfo(
          remainingPercent: rem,
          evenPaceRemainingPercent: evenPaceRemaining,
          pace: pace,
          projectedExhaustedAtSec: nil,
          projectedRemainingAtResetPercent: nil,
          forecastTone: nil
        )
      }

      if usedPercent >= 100 {
        return QuotaWindowPaceInfo(
          remainingPercent: rem,
          evenPaceRemainingPercent: evenPaceRemaining,
          pace: pace,
          projectedExhaustedAtSec: nil,
          projectedRemainingAtResetPercent: 0,
          forecastTone: .danger
        )
      }

      let windowStartSec = resetsAt - durationSec
      let observedSec = observedAt?.timeIntervalSince1970 ?? nowSec
      let rateSampleSec = (observedSec > windowStartSec && observedSec < resetsAt) ? observedSec : nowSec
      let elapsedForRateSec = rateSampleSec - windowStartSec

      guard elapsedForRateSec >= 300, usedPercent >= 1 else {
        return QuotaWindowPaceInfo(
          remainingPercent: rem,
          evenPaceRemainingPercent: evenPaceRemaining,
          pace: pace,
          projectedExhaustedAtSec: nil,
          projectedRemainingAtResetPercent: nil,
          forecastTone: nil
        )
      }

      let ratePerSec = usedPercent / elapsedForRateSec
      let remainingFromSampleSec = resetsAt - rateSampleSec
      let timeToExhaustFromSampleSec = rem / ratePerSec

      if timeToExhaustFromSampleSec < remainingFromSampleSec {
        let projectedExhaustedAtSec = (rateSampleSec + timeToExhaustFromSampleSec).rounded()
        return QuotaWindowPaceInfo(
          remainingPercent: rem,
          evenPaceRemainingPercent: evenPaceRemaining,
          pace: pace,
          projectedExhaustedAtSec: projectedExhaustedAtSec,
          projectedRemainingAtResetPercent: nil,
          forecastTone: .danger
        )
      }

      let projectedUsedAtReset = min(100, ratePerSec * durationSec)
      let projectedRemaining = max(0, min(100, Int((100 - projectedUsedAtReset).rounded())))
      let tone: QuotaForecastTone = projectedRemaining <= 10 ? .warn : .ok
      return QuotaWindowPaceInfo(
        remainingPercent: rem,
        evenPaceRemainingPercent: evenPaceRemaining,
        pace: pace,
        projectedExhaustedAtSec: nil,
        projectedRemainingAtResetPercent: projectedRemaining,
        forecastTone: tone
      )
    }
  }

  var message: String? {
    switch status {
    case "ok": return nil
    case "unavailable": return "App Server 暂不可用"
    case "incompatible": return "当前服务版本不支持 Codex 额度，请更新后重试"
    case "unsupported": return "当前版本或登录方式不支持 Codex 额度"
    case "not_logged_in": return "请先在 App Server 所在电脑登录 Codex 的 ChatGPT 订阅"
    default: return "额度更新失败，请稍后重试"
    }
  }
}

/// Mirrors shared/app-server/agy-quota. Reset timestamps are Unix seconds.
struct AgyQuotaSnapshot: Decodable {
  let protocolVersion: Int
  let status: String
  let observedAt: String?
  let sampleAgeMs: Double?
  let groups: [Group]

  struct Window: Decodable, Identifiable {
    let id: String
    let label: String
    let kind: String
    let usedPercent: Double
    let windowDurationMins: Double
    let resetsAt: Double?
    var remaining: Double { max(0, min(100, 100 - usedPercent)) }
    var asQuotaWindow: CodexQuotaSnapshot.Window {
      CodexQuotaSnapshot.Window(
        usedPercent: usedPercent,
        windowDurationMins: windowDurationMins,
        resetsAt: resetsAt
      )
    }
  }

  struct Group: Decodable, Identifiable {
    let id: String
    let name: String
    let description: String?
    let weekly: Window?
    let shortWindow: Window?
    let windows: [Window]
  }

  var message: String? {
    switch status {
    case "ok": return nil
    case "unavailable": return "AGY 额度服务暂不可用"
    case "incompatible": return "当前服务版本不支持 AGY 额度，请更新后重试"
    case "unsupported": return "当前环境未安装或不支持 Antigravity (agy) 订阅额度"
    case "not_logged_in": return "请先在当前电脑完成 Antigravity (agy) 账号登录"
    default: return "AGY 额度更新失败，请稍后重试"
    }
  }
}

private enum QuotaRequestTimeout {
  /// Matches Web/Desktop (75s) above Backend (70s) and App Server AGY CLI (60s) budgets.
  static let seconds: TimeInterval = 75
}

extension APIClient {
  func codexQuota(force: Bool) async throws -> CodexQuotaSnapshot {
    try await authorized(
      "/api/codex/quota" + (force ? "?refresh=1" : ""),
      requestTimeout: QuotaRequestTimeout.seconds
    )
  }

  func agyQuota(force: Bool) async throws -> AgyQuotaSnapshot {
    try await authorized(
      "/api/agy/quota" + (force ? "?refresh=1" : ""),
      requestTimeout: QuotaRequestTimeout.seconds
    )
  }
}
