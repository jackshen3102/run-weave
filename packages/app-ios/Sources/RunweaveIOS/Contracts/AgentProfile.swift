import Foundation

struct AgentProfile: Decodable, Identifiable, Equatable {
  let id: String
  let label: String
  let provider: String
  let model: String?
  let reasoningEffort: String?
  let notes: String?
  let availability: String
  let availabilityReason: String?
  let isDefaultCodeReview: Bool

  var isAvailable: Bool { availability == "available" }

  var summaryLabel: String {
    var parts = [label, provider]
    if let model, !model.isEmpty { parts.append(model) }
    if isDefaultCodeReview { parts.append("默认") }
    return parts.joined(separator: " · ")
  }
}

struct AgentProfilesResponse: Decodable, Equatable {
  let profiles: [AgentProfile]
  let defaultCodeReviewProfileId: String?
  let codeReviewHeterogeneous: Bool?
}
