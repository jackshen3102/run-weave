import CryptoKit
import Foundation

/// Immutable transport; all clients of a computer share one credential owner.
public actor APIClient {
  public nonisolated let baseURL: URL
  public nonisolated let connectionID: String
  /// Session binding stays on the approved login URL when a verified route changes.
  public nonisolated let authenticationConnectionID: String
  let credentials: ComputerCredentialSession
  private let session: URLSession
  private nonisolated let socketSession: URLSession
  nonisolated let publicLink: PublicLinkRoute?
  nonisolated func terminalSocket(with request: URLRequest) -> URLSessionWebSocketTask {
    socketSession.webSocketTask(with: request)
  }
  private var closed = false
  private nonisolated let transportAccess = ConnectionTransportAccess()
  nonisolated func suspendTransport() { transportAccess.set(false) }
  nonisolated func resumeTransport() { transportAccess.set(true) }
  private var importingMobileLogin = false
  private var mobileLoginImportTask: Task<Void, Error>?
  var previewCache = ScopedCache()
  func diagnosticSnapshot() async -> DiagnosticStore.Snapshot {
    await DiagnosticStore.shared.snapshot(scope: connectionID)
  }
  func clearDiagnosticRecords() async throws {
    try await DiagnosticStore.shared.clear(scope: connectionID)
  }

  static func normalize(_ base: String) throws -> URL {
    guard var value = URLComponents(string: base.trimmingCharacters(in: .whitespacesAndNewlines)),
      let scheme = value.scheme?.lowercased(), ["http", "https"].contains(scheme),
      let host = value.host, !host.isEmpty, value.user == nil, value.password == nil
    else { throw APIError.invalidURL }
    value.scheme = scheme
    value.host = host.lowercased()
    value.query = nil
    value.fragment = nil
    while value.path.hasSuffix("/") { value.path.removeLast() }
    guard let url = value.url else { throw APIError.invalidURL }
    return url
  }

  public init(base: String, connectionID: String, credentialAccount: String? = nil, loginBase: String? = nil) throws {
    try self.init(base: base, connectionID: connectionID, credentialAccount: credentialAccount, loginBase: loginBase, link: nil)
  }

  init(base: String, connectionID: String, credentialAccount: String?, loginBase: String?, link: PublicLinkRoute?) throws {
    baseURL = try Self.normalize(base)
    if let link {
      try link.validate()
      guard link.includes(baseURL.absoluteString) else { throw APIError.invalidURL }
    }
    publicLink = link
    self.connectionID = Self.diagnosticConnectionID(base: baseURL, id: connectionID)
    let loginURL = try loginBase.map(Self.normalize) ?? baseURL
    authenticationConnectionID = Self.diagnosticConnectionID(base: loginURL, id: connectionID)
    credentials = try ComputerCredentialSession.shared(account: credentialAccount ?? self.connectionID)
    let config = URLSessionConfiguration.ephemeral
    config.timeoutIntervalForRequest = 20
    config.timeoutIntervalForResource = 30
    config.httpCookieStorage = nil
    session = URLSession(configuration: config, delegate: ConnectionRedirectGuard(route: link), delegateQueue: nil)
    let sockets = URLSessionConfiguration.ephemeral
    sockets.httpCookieStorage = nil
    socketSession = URLSession(configuration: sockets, delegate: ConnectionRedirectGuard(route: link), delegateQueue: nil)
  }

  deinit {
    session.invalidateAndCancel()
    socketSession.invalidateAndCancel()
  }

  static func diagnosticConnectionID(base: URL, id: String) -> String {
    id + ":" + SHA256.hash(data: Data(base.absoluteString.utf8))
      .map { String(format: "%02x", $0) }.joined()
  }
  func hasCredentials() async -> Bool {
    if closed { return false }
    return await credentials.hasCredentials()
  }
  func isClosed() -> Bool { closed }
  func close() async {
    closed = true
    _ = await mobileLoginImportTask?.result
    await credentials.settle()
    previewCache.clear()
    session.invalidateAndCancel()
    socketSession.invalidateAndCancel()
    await DiagnosticStore.shared.flush()
  }

  public func login(username: String, password: String) async throws {
    guard publicLink == nil else { throw MobileLoginFailure(message: "请切回可信的本地线路登录。") }
    guard !closed else { throw CancellationError() }
    await credentials.settle()
    previewCache.clear()
    do {
      var next: AuthTokens = try await request(
        "/api/auth/login", method: "POST", body: ["username": username, "password": password],
        connectionIDOverride: connectionID)
      guard !closed, !Task.isCancelled else { throw CancellationError() }
      next.expiresAt = Date().addingTimeInterval(next.expiresIn)
      try await credentials.replace(next)
      try await bootstrapIdentity(replacing: true)
    } catch APIError.http(401) { throw APIError.loginRejected }
  }

  func bootstrapIdentity(replacing: Bool = false) async throws {
    do {
      let identity: ConnectionIdentity = try await authorized("/api/connection/identity", requestTimeout: 5)
      try await credentials.bind(identity, replacing: replacing)
    } catch APIError.http(503) {
      // Identity failure does not revoke an explicitly approved single-route login.
    } catch APIError.http(404) {
      // Old Backends retain their explicitly configured single route.
    }
  }

  func importMobileLogin(_ result: MobileLoginResult,
    commitConnection: @escaping @MainActor () throws -> Void) async throws {
    try result.validate()
    guard !closed, transportAccess.enabled, !importingMobileLogin else { throw CancellationError() }
    importingMobileLogin = true
    defer { importingMobileLogin = false }
    let next = AuthTokens(accessToken: result.accessToken, refreshToken: result.refreshToken,
      expiresIn: result.expiresIn, sessionId: result.sessionId,
      expiresAt: Date().addingTimeInterval(result.expiresIn))
    let task = Task { try await credentials.importLogin(next, commit: commitConnection) }
    mobileLoginImportTask = task
    defer { mobileLoginImportTask = nil }
    try await task.value
    previewCache.clear()
  }

  func clearCredentials() async throws {
    _ = await mobileLoginImportTask?.result
    previewCache.clear()
    try await credentials.clear()
  }

  func logout() async throws {
    _ = await mobileLoginImportTask?.result
    let token = try? await credentials.snapshot().tokens?.accessToken
    try await clearCredentials()
    if let token {
      let _: EmptyResponse? = try? await request("/api/auth/logout", method: "POST", bearer: token)
    }
  }

  #if DEBUG
    func revokeRemoteLoginForValidation() async throws {
      guard baseURL.host == "127.0.0.1" || baseURL.host == "localhost" else {
        throw APIError.invalidURL
      }
      // Deliberately retain local credentials to exercise a real 401 + failed refresh on the next write.
      let _: EmptyResponse = try await authorized(
        "/api/auth/logout", method: "POST", retryUnauthorized: false)
    }
  #endif

  func verify() async throws {
    let _: Verification = try await authorized("/api/auth/verify", requestTimeout: 5)
  }
  func overview() async throws -> HomeOverview { try await authorized("/api/app/home/overview") }
  func attentionSnapshot() async throws -> AttentionSnapshot {
    try await authorized("/api/attention/slots")
  }
  func focusTerminalPanel(terminalID: String, panelID: String) async throws {
    let value: AttentionPanelFocusResponse = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(terminalID))/panels/\(Self.pathComponent(panelID))",
      method: "PATCH", body: ["focus": true], retryUnauthorized: false)
    guard value.activePanelId == panelID else { throw APIError.invalidResponse }
  }
  func homeConversationPreviews(ids: [String]) async throws -> HomeConversationPreviewsResponse {
    var items: [HomeConversationPreviewsResponse.Item] = []
    for start in stride(from: 0, to: ids.count, by: 100) {
      try Task.checkCancellation()
      let response: HomeConversationPreviewsResponse = try await authorized(
        "/api/app/home/conversation-previews", method: "POST",
        body: ["terminalSessionIds": Array(ids[start..<min(start + 100, ids.count)])])
      items.append(contentsOf: response.sessions)
    }
    return HomeConversationPreviewsResponse(sessions: items)
  }
  func homeBranchStatuses(ids: [String], refresh: Bool) async throws -> HomeBranchStatusResponse {
    try await authorized("/api/app/home/branch-status", method: "POST",
      body: ["terminalSessionIds": ids, "refresh": refresh])
  }

  func branchUpdates(terminalID: String, refresh: Bool) async throws -> BranchUpdatesResponse {
    try await authorized("/api/app/home/branch-updates/\(Self.pathComponent(terminalID))?refresh=\(refresh)")
  }

  func details(id: String) async throws -> TerminalDetails {
    try await authorized("/api/terminal/session/\(Self.pathComponent(id))?includeScrollback=false")
  }
  func history(id: String) async throws -> TerminalDetails {
    try await authorized("/api/terminal/session/\(Self.pathComponent(id))/history")
  }
  func terminalAnsiScrollback(id: String, panelID: String? = nil) async throws -> TerminalAnsiScrollbackResponse {
    var suffix = ""
    if let panelID, !panelID.isEmpty {
      var components = URLComponents()
      components.queryItems = [URLQueryItem(name: "panelId", value: panelID)]
      suffix = components.percentEncodedQuery.map { "?" + $0 } ?? ""
    }
    let value: TerminalAnsiScrollbackResponse = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))/scrollback/ansi" + suffix)
    guard value.terminalSessionId == id, value.paneId.hasPrefix("%") else {
      throw APIError.invalidResponse
    }
    return value
  }
  func terminalConversation(
    id: String, panelID: String?, expectedThreadID: String?, metricsOnly: Bool = false
  ) async throws -> TerminalConversation {
    var query: [URLQueryItem] = []
    if let panelID { query.append(URLQueryItem(name: "panelId", value: panelID)) }
    if let expectedThreadID { query.append(URLQueryItem(name: "expectedThreadId", value: expectedThreadID)) }
    if metricsOnly { query.append(URLQueryItem(name: "metricsOnly", value: "1")) }
    var components = URLComponents()
    components.queryItems = query.isEmpty ? nil : query
    let suffix = components.percentEncodedQuery.map { "?" + $0 } ?? ""
    return try await authorized("/api/terminal/session/\(Self.pathComponent(id))/conversation" + suffix,
      retryUnauthorized: false,
      decodeError: { _, data in try? JSONDecoder().decode(TerminalConversationFailure.self, from: data) })
  }
  func terminalPanels(id: String) async throws -> TerminalPanelWorkspace {
    try await authorized("/api/terminal/session/\(Self.pathComponent(id))/panels", retryUnauthorized: false)
  }
  func terminalAgentSettings(id: String) async throws -> TerminalAgentSettingsResponse {
    try await authorized("/api/terminal/session/\(Self.pathComponent(id))/agent-settings",
      decodeError: { status, data in TerminalAgentSettingsFailure.decode(status: status, data: data) })
  }
  func updateTerminalAgentSettings(id: String, settings: TerminalAgentSettings,
    model: String, effort: String) async throws -> TerminalAgentSettingsResponse {
    try await authorized("/api/terminal/session/\(Self.pathComponent(id))/agent-settings",
      method: "PUT",
      body: ["panelId": settings.panelId as Any? ?? NSNull(),
        "threadId": settings.threadId as Any? ?? NSNull(), "expectedRevision": settings.revision,
        "model": model, "reasoningEffort": effort],
      retryUnauthorized: false,
      decodeError: { status, data in TerminalAgentSettingsFailure.decode(status: status, data: data) })
  }
  func createProject(name: String, path: String?) async throws -> TerminalProject {
    try await authorized(
      "/api/terminal/project", method: "POST",
      body: ["name": name, "path": path as Any? ?? NSNull()], retryUnauthorized: false)
  }
  func createTerminal(projectID: String) async throws -> CreatedTerminal {
    try await authorized(
      "/api/terminal/session", method: "POST", body: ["projectId": projectID],
      retryUnauthorized: false)
  }
  func previewWorktree(parent: String) async throws -> WorktreeCreatePreview {
    let value: WorktreeCreatePreview = try await authorized("/api/terminal/project/\(Self.pathComponent(parent))/worktree-create-preview")
    guard value.parentProjectId == parent else { throw APIError.invalidResponse }
    return value
  }
  func createWorktree(parent: String, operation: UUID, name: String, branch: String, base: String,
    existing: Bool, agent: String, approvedRevision: String?) async throws -> WorktreeCreation {
    var body: [String: Any] = ["operationId": operation.uuidString, "name": name, "branch": branch,
      "baseRef": base, "checkoutExistingBranch": existing, "launchAgent": agent, "runSetup": approvedRevision != nil]
    if let approvedRevision { body["approvedSetupRevision"] = approvedRevision }
    let value: WorktreeCreation = try await authorized("/api/terminal/project/\(Self.pathComponent(parent))/contexts",
      method: "POST", body: body, retryUnauthorized: false)
    guard value.context.parentProjectId == parent, !value.context.isPrimary else { throw APIError.invalidResponse }
    return value
  }
  func projectContexts(parentProjectID: String) async throws -> [TerminalProjectContext] {
    let contexts: [TerminalProjectContext] = try await authorized(
      "/api/terminal/project/\(Self.pathComponent(parentProjectID))/contexts")
    guard contexts.allSatisfy({ $0.parentProjectId == parentProjectID }),
      Set(contexts.map(\.id)).count == contexts.count,
      contexts.filter({ $0.isPrimary }).count == 1,
      contexts.first(where: { $0.isPrimary })?.id == parentProjectID
    else { throw APIError.invalidResponse }
    return contexts
  }
  func updateTerminal(id: String, change: TerminalMetadataChange) async throws -> UpdatedTerminal {
    let value: UpdatedTerminal = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))", method: "PATCH",
      body: change.body, retryUnauthorized: false)
    guard value.terminalSessionId == id else { throw APIError.invalidResponse }
    if case .project(let projectID) = change, value.projectId != projectID {
      throw APIError.invalidResponse
    }
    return value
  }
  func deleteTerminal(id: String) async throws {
    let _: EmptyResponse = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))", method: "DELETE", retryUnauthorized: false)
  }
  func reportCompletionViewed(id: String, revision: Int) async throws {
    struct Workspace: Decodable { let activePanelId: String }
    let workspace: Workspace = try await authorized("/api/terminal/session/\(Self.pathComponent(id))/panels")
    try Task.checkCancellation()
    let _: EmptyResponse = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))/completion-viewed", method: "POST",
      body: ["completionRevision": revision, "panelIds": [workspace.activePanelId]], retryUnauthorized: false)
  }

  func acknowledgeTerminal(id: String, revision: Int) async throws
    -> TerminalCompletionAcknowledgement
  {
    let value: TerminalCompletionAcknowledgement = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))", method: "PATCH",
      body: ["acknowledgedCompletionRevision": revision], retryUnauthorized: false)
    guard value.terminalSessionId == id, value.acknowledgedCompletionRevision >= revision,
      value.completionRevision >= value.acknowledgedCompletionRevision
    else { throw APIError.invalidResponse }
    return value
  }
  public func terminalTicket(id: String) async throws -> String {
    let value: Ticket = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))/ws-ticket", method: "POST")
    return value.ticket
  }
  func eventTicket() async throws -> EventTicket {
    try await authorized("/api/terminal/events/ws-ticket", method: "POST")
  }

  /// Acceptance is not process completion. Never automatically retry a business write.
  func terminalInput(id: String, data: String, mode: String, recordQuickInput: Bool? = nil,
    submitKey: TerminalPromptSubmitKey? = nil, operationID: String = UUID().uuidString, exitCopyMode: Bool = false) async throws {
    var body: [String: Any] = ["data": data, "mode": mode, "operationId": operationID]
    if exitCopyMode { body["exitCopyMode"] = true }
    if let recordQuickInput { body["recordQuickInput"] = recordQuickInput }
    if let submitKey {
      body["submit"] = true
      body["submitKey"] = submitKey.rawValue
    }
    let value: InputAcceptance = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))/input", method: "POST",
      body: body, retryUnauthorized: false
    )
    guard value.operationId == operationID, value.terminalSessionId == id,
      value.inputAccepted, value.inputEnqueued
    else {
      throw APIError.invalidResponse
    }
  }
  func interrupt(id: String) async throws {
    let operationID = UUID().uuidString
    let value: InputAcceptance = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(id))/interrupt", method: "POST",
      body: ["operationId": operationID],
      retryUnauthorized: false)
    guard value.operationId == operationID, value.terminalSessionId == id,
      value.inputAccepted, value.inputEnqueued, value.interruptAccepted == true
    else {
      throw APIError.invalidResponse
    }
  }

  public nonisolated func webSocketURL(
    terminalID: String, ticket: String, resumeClientID: String? = nil,
    resumeStreamID: String? = nil, resumeOffset: Int? = nil,
    cols: Int? = nil, rows: Int? = nil
  ) throws -> URL {
    try socketURL(
      path: "/ws/terminal",
      query: [
        URLQueryItem(name: "terminalSessionId", value: terminalID),
        URLQueryItem(name: "token", value: ticket),
        URLQueryItem(name: "resumeClientId", value: resumeClientID),
        URLQueryItem(name: "resumeStreamId", value: resumeStreamID),
        URLQueryItem(name: "resumeOffset", value: resumeOffset.map(String.init)),
        URLQueryItem(name: "cols", value: cols.map(String.init)),
        URLQueryItem(name: "rows", value: rows.map(String.init)),
      ])
  }
  nonisolated func eventSocketURL(ticket: String, after: String?) throws -> URL {
    try socketURL(
      path: "/ws/terminal-events",
      query: [
        URLQueryItem(name: "token", value: ticket), URLQueryItem(name: "after", value: after ?? ""),
        URLQueryItem(name: "deviceStatus", value: "1"),
      ])
  }
  nonisolated func connectionSocketRequest(_ url: URL, attemptID: String) -> URLRequest {
    var request = URLRequest(url: url)
    request.setValue("app", forHTTPHeaderField: "X-Auth-Client")
    request.setValue(authenticationConnectionID, forHTTPHeaderField: "X-Connection-ID")
    request.setValue(attemptID, forHTTPHeaderField: "X-Connection-Attempt-ID")
    return request
  }
  func localBrowserSocketRequest() async throws -> URLRequest {
    guard publicLink == nil else { throw APIError.invalidURL }
    guard !closed, transportAccess.enabled, !importingMobileLogin else { throw CancellationError() }
    let initial = try await credentials.snapshot()
    guard var current = initial.tokens else { throw APIError.credentialsUnavailable }
    if let expiry = current.expiresAt, expiry.timeIntervalSinceNow < 15 { current = try await refresh(expected: current.refreshToken) }
    guard !closed, transportAccess.enabled, initial.revision == (try await credentials.snapshot()).revision, !Task.isCancelled else { throw CancellationError() }
    var request = URLRequest(url: try socketURL(path: "/ws/browser-local", query: []))
    request.setValue("Bearer \(current.accessToken)", forHTTPHeaderField: "Authorization")
    request.setValue("app", forHTTPHeaderField: "X-Auth-Client")
    request.setValue(authenticationConnectionID, forHTTPHeaderField: "X-Connection-ID")
    return request
  }

  private nonisolated func socketURL(path: String, query: [URLQueryItem]) throws -> URL {
    guard var value = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
      throw APIError.invalidURL
    }
    value.scheme = value.scheme == "https" ? "wss" : "ws"
    value.path += path
    value.queryItems = query
    guard let result = value.url else { throw APIError.invalidURL }
    return result
  }

  func authorized<T: Decodable>(
    _ path: String, method: String = "GET", body: [String: Any]? = nil,
    retryUnauthorized: Bool = true, idempotencyKey: String? = nil, requestTimeout: TimeInterval? = nil,
    additionalHeaders: [String: String] = [:],
    decodeForbiddenError: Bool = false,
    decodeError: ((Int, Data) -> Error?)? = nil,
    decode: ((Data) throws -> T)? = nil,
    download: ((URL) throws -> T)? = nil
  ) async throws -> T {
    let deadline = requestTimeout.map { Date().addingTimeInterval($0) }
    func remainingTimeout() throws -> TimeInterval? {
      guard let deadline else { return nil }
      let remaining = deadline.timeIntervalSinceNow
      guard remaining > 0 else { throw URLError(.timedOut) }
      return remaining
    }
    guard !closed, transportAccess.enabled, !importingMobileLogin else { throw CancellationError() }
    let initial = try await credentials.snapshot()
    guard var current = initial.tokens else { throw APIError.credentialsUnavailable }
    if let expiry = current.expiresAt, expiry.timeIntervalSinceNow < 15 { current = try await refresh(expected: current.refreshToken, timeout: try remainingTimeout() ?? 5) }
    guard !closed, transportAccess.enabled, initial.revision == (try await credentials.snapshot()).revision, !Task.isCancelled else { throw CancellationError() }
    do {
      let value: T = try await request(path, method: method, body: body, bearer: current.accessToken,
        idempotencyKey: idempotencyKey, requestTimeout: try remainingTimeout(), additionalHeaders: additionalHeaders, decodeForbiddenError: decodeForbiddenError, decodeError: decodeError, decode: decode, download: download)
      guard !closed, transportAccess.enabled, initial.revision == (try await credentials.snapshot()).revision, !Task.isCancelled else { throw CancellationError() }
      return value
    } catch APIError.http(401) {
      guard !closed, transportAccess.enabled, initial.revision == (try await credentials.snapshot()).revision else { throw CancellationError() }
      let latest = try await credentials.snapshot().tokens
      let renewed: AuthTokens
      if let latest, latest.accessToken != current.accessToken { renewed = latest }
      else { renewed = try await refresh(expected: current.refreshToken, timeout: try remainingTimeout() ?? 5) }
      guard !closed, transportAccess.enabled, initial.revision == (try await credentials.snapshot()).revision, !Task.isCancelled else { throw CancellationError() }
      guard retryUnauthorized else { throw APIError.writeRequiresRetry }
      do {
        let value: T = try await request(path, method: method, body: body, bearer: renewed.accessToken,
          idempotencyKey: idempotencyKey, requestTimeout: try remainingTimeout(), additionalHeaders: additionalHeaders, decodeForbiddenError: decodeForbiddenError, decodeError: decodeError, decode: decode, download: download)
        guard !closed, transportAccess.enabled, initial.revision == (try await credentials.snapshot()).revision, !Task.isCancelled else { throw CancellationError() }
        return value
      } catch APIError.http(401) {
        if !closed, initial.revision == (try await credentials.snapshot()).revision { try await clearCredentials() }
        throw APIError.credentialsUnavailable
      }
    }
  }

  private func refresh(expected: String, timeout: TimeInterval = 5) async throws -> AuthTokens {
    guard !closed, transportAccess.enabled else { throw CancellationError() }
    return try await credentials.refresh(expected: expected) { token in
      guard self.transportAccess.enabled else { throw CancellationError() }
      return try await self.request("/api/auth/refresh", method: "POST", body: ["refreshToken": token], requestTimeout: timeout)
    }
  }

  private func request<T: Decodable>(
    _ path: String, method: String, body: [String: Any]? = nil, bearer: String? = nil,
    idempotencyKey: String? = nil, requestTimeout: TimeInterval? = nil,
    connectionIDOverride: String? = nil,
    additionalHeaders: [String: String] = [:],
    decodeForbiddenError: Bool = false,
    decodeError: ((Int, Data) -> Error?)? = nil,
    decode: ((Data) throws -> T)? = nil,
    download: ((URL) throws -> T)? = nil
  ) async throws -> T {
    let started = ProcessInfo.processInfo.systemUptime
    var responseStatus: Int?
    var failureFields: [String: String] = [:]
    defer {
      var fields = [
        "method": method, "path": String(path.split(separator: "?").first ?? ""),
        "status": responseStatus.map(String.init) ?? "transport-error",
        "durationMs": String(Int((ProcessInfo.processInfo.systemUptime - started) * 1000)),
      ]
      if let operationID = body?["operationId"] as? String { fields["operationId"] = operationID }
      fields.merge(failureFields) { _, next in next }
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      DiagnosticStore.shared.append(
        scope: connectionID,
        DiagnosticRecord(
          at: formatter.string(from: Date()), source: "native-ios:http",
          message: "api.request.finished", details: fields))
    }
    do {
      guard let url = URL(string: baseURL.absoluteString + path) else { throw APIError.invalidURL }
      var request = URLRequest(url: url)
      request.httpMethod = method
    for (name, value) in additionalHeaders { request.setValue(value, forHTTPHeaderField: name) }
      request.setValue("app", forHTTPHeaderField: "X-Auth-Client")
      request.setValue(connectionIDOverride ?? authenticationConnectionID, forHTTPHeaderField: "X-Connection-ID")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      if let idempotencyKey { request.setValue(idempotencyKey, forHTTPHeaderField: "Idempotency-Key") }
      if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
      if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }
      // Resource inspection/cleanup can outlast the ordinary 20s/30s budget.
      // Keep those calls isolated without changing other endpoints or sharing cookies.
      var extendedSession: URLSession?
      if let timeout = requestTimeout {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        extendedSession = URLSession(configuration: config, delegate: ConnectionRedirectGuard(route: publicLink), delegateQueue: nil)
        request.timeoutInterval = timeout
        request.cachePolicy = .reloadIgnoringLocalCacheData
      }
      defer { extendedSession?.invalidateAndCancel() }
      let data: Data
      let response: URLResponse
      var downloadedFile: URL?
      defer { if let downloadedFile { try? FileManager.default.removeItem(at: downloadedFile) } }
      if download != nil {
        let result = try await (extendedSession ?? session).download(for: request)
        downloadedFile = result.0; response = result.1
        if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
          data = Data()
        } else {
          let file = try FileHandle(forReadingFrom: result.0)
          defer { try? file.close() }
          data = try file.read(upToCount: 65536) ?? Data()
        }
      } else { (data, response) = try await (extendedSession ?? session).data(for: request) }
      guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
      responseStatus = http.statusCode
      if (300..<400).contains(http.statusCode) { throw ConnectionIdentityFailure.redirectRejected }
      if http.statusCode == 401,
        let failure = try? JSONDecoder().decode(ServerFailure.self, from: data),
        failure.message == "Tunnel token required"
      {
        // This precedes App authentication on the Backend; refreshing or deleting App tokens cannot fix it.
        throw APIError.tunnelAuthenticationRequired
      }
      guard (200..<300).contains(http.statusCode) else {
        // Authentication errors retain their existing refresh and permission handling.
        if http.statusCode != 401, (http.statusCode != 403 || decodeForbiddenError),
          let failure = decodeError?(http.statusCode, data)
        { throw failure }
        throw APIError.http(http.statusCode)
      }
      if let download, let downloadedFile { return try download(downloadedFile) }
      if let decode { return try decode(data) }
      if T.self == EmptyResponse.self {
        return try JSONDecoder().decode(T.self, from: Data("{}".utf8))
      }
      do { return try JSONDecoder().decode(T.self, from: data) } catch {
        throw APIError.invalidResponse
      }
    } catch {
      failureFields = DiagnosticRecord.errorFields(error)
      throw error
    }
  }

  nonisolated static func pathComponent(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
  }
}

private struct Ticket: Decodable {
  let ticket: String
  let expiresIn: Double
}
private struct Verification: Decodable { let valid: Bool }
struct EmptyResponse: Decodable {}
private struct ServerFailure: Decodable { let message: String }
private struct InputAcceptance: Decodable {
  let operationId: String
  let terminalSessionId: String
  let inputAccepted: Bool
  let inputEnqueued: Bool
  let interruptAccepted: Bool?
}
