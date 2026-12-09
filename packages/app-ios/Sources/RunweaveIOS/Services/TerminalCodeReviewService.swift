import Foundation

struct TerminalCodeReviewServerError: Error, LocalizedError {
  let statusCode: Int
  let code: String?
  let message: String

  private struct Body: Decodable {
    let code: String?
    let message: String?
  }

  static func decode(status: Int, data: Data) -> Error? {
    guard status != 401, status != 404, status != 501,
      let body = try? JSONDecoder().decode(Body.self, from: data),
      let message = body.message, !message.isEmpty else { return nil }
    return Self(statusCode: status, code: body.code, message: message)
  }

  var errorDescription: String? { message }
}

struct TerminalCodeReviewStartOptions: Equatable {
  var kind: TerminalCodeReviewKind = .code
  var planFilePaths: [String] = []
  var panelID: String? = nil
  var profileID: String? = nil
  var provider: String? = nil
  var heterogeneous: Bool? = nil
}

struct TerminalCodeReviewService {
  let api: APIClient
  func list(terminalID: String, before: String? = nil, kind: TerminalCodeReviewKind? = nil, panelID: String? = nil) async throws -> TerminalCodeReviewPage {
    var query = URLComponents()
    var items: [URLQueryItem] = []
    if let before { items.append(URLQueryItem(name: "before", value: before)) }
    if let kind { items.append(URLQueryItem(name: "kind", value: kind.rawValue)) }
    if let panelID, !panelID.isEmpty, panelID != "default" { items.append(URLQueryItem(name: "panelId", value: panelID)) }
    if !items.isEmpty { query.queryItems = items }
    let suffix = query.percentEncodedQuery.map { "?\($0)" } ?? ""
    return try await api.authorized(
      "/api/terminal/session/\(APIClient.pathComponent(terminalID))/code-reviews\(suffix)",
      decodeError: TerminalCodeReviewServerError.decode
    )
  }
  func planCandidates(terminalID: String) async throws -> TerminalCodeReviewPlanCandidatesResponse {
    try await api.authorized(
      "/api/terminal/session/\(APIClient.pathComponent(terminalID))/code-reviews/plan-candidates",
      decodeError: TerminalCodeReviewServerError.decode
    )
  }
  func profiles() async throws -> AgentProfilesResponse {
    try await api.authorized("/api/agent-profiles")
  }
  func start(terminalID: String, requestID: String, options: TerminalCodeReviewStartOptions) async throws -> TerminalCodeReviewRun {
    var body: [String: Any] = ["requestId": requestID]
    if let panelID = options.panelID, !panelID.isEmpty { body["panelId"] = panelID }
    if options.kind == .plan {
      body["kind"] = TerminalCodeReviewKind.plan.rawValue
      body["planFilePaths"] = options.planFilePaths
    }
    if let profileID = options.profileID, !profileID.isEmpty { body["profileId"] = profileID }
    if let provider = options.provider, !provider.isEmpty { body["provider"] = provider }
    if let heterogeneous = options.heterogeneous { body["heterogeneous"] = heterogeneous }
    return try await api.authorized(
      "/api/terminal/session/\(APIClient.pathComponent(terminalID))/code-reviews",
      method: "POST",
      body: body,
      retryUnauthorized: false,
      decodeError: TerminalCodeReviewServerError.decode
    )
  }
  func detail(_ reviewID: String) async throws -> TerminalCodeReviewDetail {
    try await api.authorized(
      "/api/terminal/code-reviews/\(APIClient.pathComponent(reviewID))",
      decodeError: TerminalCodeReviewServerError.decode
    )
  }
  func close(_ reviewID: String) async throws -> TerminalCodeReviewRun {
    try await api.authorized(
      "/api/terminal/code-reviews/\(APIClient.pathComponent(reviewID))/close",
      method: "POST",
      retryUnauthorized: false,
      decodeError: TerminalCodeReviewServerError.decode
    )
  }
  func artifact(reviewID: String, artifact: TerminalCodeReviewReport.Artifact) async throws -> URL {
    struct Saved: Decodable { let url: URL }
    let value: Saved = try await api.authorized("/api/terminal/code-reviews/\(APIClient.pathComponent(reviewID))/artifacts/\(APIClient.pathComponent(artifact.artifactId))", download: { source in
      let directory = FileManager.default.temporaryDirectory.appendingPathComponent("code-review-\(UUID().uuidString)")
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      let url = directory.appendingPathComponent((artifact.path as NSString).lastPathComponent)
      try FileManager.default.copyItem(at: source, to: url)
      return Saved(url: url)
    })
    return value.url
  }
}
