import Foundation

/// Bind a short-lived ticket to the same transport that issued it.
struct PreviewResource {
  let url: URL
  let link: PublicLinkRoute?

  init(api: APIClient, path: String, prefix: String) throws {
    guard path.hasPrefix(prefix), let url = URL(string: api.baseURL.absoluteString + path)
    else { throw APIError.invalidURL }
    self.url = url
    link = api.publicLink
  }
}

extension APIClient {
  private nonisolated func previewPath(
    _ projectID: String, _ resource: String, _ query: [String: String] = [:]
  ) -> String {
    var components = URLComponents()
    components.path = "/api/terminal/project/\(projectID)/preview/\(resource)"
    // Project IDs can include worktree punctuation; encode the path component independently.
    let path = "/api/terminal/project/\(Self.pathComponent(projectID))/preview/\(resource)"
    components.queryItems = query.sorted { $0.key < $1.key }.map {
      URLQueryItem(name: $0.key, value: $0.value)
    }
    // URLComponents leaves literal '+' intact, but the Backend query parser decodes it as a space.
    let encodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    return path + (encodedQuery.map { "?" + $0 } ?? "")
  }
  func previewSnapshot<T: Decodable>(
    projectID: String, resource: String, query: [String: String] = [:],
    decode: ((Data) throws -> T)? = nil
  ) async -> T? {
    guard await hasCredentials(),
      let data = previewCache.value(previewPath(projectID, resource, query), freshOnly: false)
    else { return nil }
    return try? (decode ?? { try JSONDecoder().decode(T.self, from: $0) })(data)
  }
  func directory(projectID: String, path: String, force: Bool = false) async throws
    -> PreviewDirectory
  {
    try await cachedPreview(
      previewPath(projectID, "directory", ["path": path, "limit": "400"]), force: force)
  }
  func searchFiles(projectID: String, query: String, force: Bool = false) async throws
    -> PreviewSearch
  {
    try await cachedPreview(
      previewPath(projectID, "files/search", ["q": query, "limit": "50"]), force: force)
  }
  func changes(projectID: String, force: Bool = false) async throws -> PreviewChanges {
    try await cachedPreview(previewPath(projectID, "git-changes"), force: force)
  }
  func branchChanges(projectID: String, force: Bool = false) async throws -> PreviewBranchChanges {
    try await cachedPreview(previewPath(projectID, "git-branch-changes"), force: force)
  }
  func branchCommits(projectID: String, commitOid: String? = nil, force: Bool = false) async throws
    -> PreviewBranchCommits
  {
    var query: [String: String] = [:]
    if let commitOid { query["commitOid"] = commitOid }
    return try await cachedPreview(previewPath(projectID, "git-branch-commits", query), force: force)
  }
  func file(projectID: String, path: String, force: Bool = false) async throws -> PreviewFile {
    try await cachedPreview(previewPath(projectID, "file", ["path": path]), force: force)
  }
  func savePreviewFile(projectID: String, file: PreviewFile, content: String,
                       overwrite: Bool = false) async throws -> PreviewFile {
    guard file.base == "project", !file.readonly, let mtime = file.mtimeMs else {
      throw APIError.http(403)
    }
    // A lost response can follow a successful write. Invalidate reads, never replay the PUT.
    defer { invalidatePreview(projectID: projectID) }
    return try await authorized(previewPath(projectID, "file"), method: "PUT",
      body: ["path": file.path, "content": content, "expectedMtimeMs": mtime, "overwrite": overwrite],
      retryUnauthorized: false)
  }
  func videoPreviewTicket(projectID: String, path: String) async throws -> VideoPreviewTicket {
    try await authorized(previewPath(projectID, "video-ticket"), method: "POST", body: ["path": path])
  }
  func htmlPreviewTicket(projectID: String, path: String, changeKind: String? = nil,
                         version: String? = nil, baseOid: String? = nil, commitOid: String? = nil) async throws -> HtmlPreviewTicket {
    var body = ["path": path]
    if let changeKind, let version {
      body["changeKind"] = changeKind
      body["version"] = version
      if let baseOid { body["baseOid"] = baseOid }
      if let commitOid { body["commitOid"] = commitOid }
    }
    return try await authorized(previewPath(projectID, "html-ticket"), method: "POST", body: body)
  }
  func diff(projectID: String, path: String, kind: String, baseOid: String? = nil, commitOid: String? = nil, force: Bool = false) async throws -> PreviewDiff {
    var query = ["path": path, "kind": kind]
    if let baseOid { query["baseOid"] = baseOid }
    if let commitOid { query["commitOid"] = commitOid }
    return try await cachedPreview(previewPath(projectID, "file-diff", query), force: force)
  }
  func changeAsset(projectID: String, path: String, kind: String, side: String, version: String, baseOid: String? = nil, commitOid: String? = nil) async throws -> Data {
    var query = ["path": path, "kind": kind, "side": side, "version": version]
    if let baseOid { query["baseOid"] = baseOid }
    if let commitOid { query["commitOid"] = commitOid }
    return try await cachedPreview(previewPath(projectID, "change-asset", query), decode: { $0 })
  }

  func asset(projectID: String, path: String) async throws -> Data {
    try await cachedPreview(previewPath(projectID, "asset", ["path": path]), decode: { $0 })
  }

  func pdf(projectID: String, path: String) async throws -> Data {
    try await authorized(previewPath(projectID, "pdf", ["path": path]), decode: { $0 })
  }

  func changePdf(
    projectID: String, path: String, kind: String, side: String, version: String,
    baseOid: String? = nil, commitOid: String? = nil
  ) async throws -> Data {
    var query = ["path": path, "kind": kind, "side": side, "version": version]
    if let baseOid { query["baseOid"] = baseOid }
    if let commitOid { query["commitOid"] = commitOid }
    return try await authorized(previewPath(projectID, "change-pdf", query), decode: { $0 })
  }

  func mutatePreview(projectID: String, mutation: PreviewMutation) async throws {
    // Invalidate even on transport failure: the server may have applied the write.
    defer { invalidatePreview(projectID: projectID) }
    switch mutation {
    case .delete(let path, let mtimeMs):
      var body: [String: Any] = ["path": path]
      if let mtimeMs { body["expectedMtimeMs"] = mtimeMs }
      let _: Data = try await authorized(
        previewPath(projectID, "file"), method: "DELETE", body: body,
        retryUnauthorized: false, decode: { $0 })
    case .reset(let path, let kind, _):
      let _: Data = try await authorized(
        previewPath(projectID, "git-change/reset"), method: "POST",
        body: ["path": path, "kind": kind], retryUnauthorized: false, decode: { $0 })
    }
  }

  private func invalidatePreview(projectID: String) {
    let prefix = previewPath(projectID, "")
    for key in Array(previewCache.flights.keys) where key.hasPrefix(prefix) {
      previewCache.flights.removeValue(forKey: key)?.cancel()
    }
    previewCache.entries = previewCache.entries.filter { !$0.key.hasPrefix(prefix) }
  }
}

extension APIClient {
  func terminalFileWorkspace(terminalID: String) async throws -> TerminalFileWorkspace {
    try await authorized("/api/terminal/session/\(Self.pathComponent(terminalID))/panels")
  }
  func resolveTerminalFile(projectID: String, terminalID: String, path: String, panelID: String?, context: TerminalFileLinkContext?) async throws -> TerminalFileResolution {
    var body: [String: Any] = ["path": path, "terminalSessionId": terminalID]
    if let panelID { body["panelId"] = panelID }
    if let context { body["context"] = ["linePrefix": context.linePrefix, "precedingLines": context.precedingLines] }
    return try await authorized(previewPath(projectID, "resolve-link"), method: "POST", body: body,
      decodeError: TerminalFileLinkResolutionError.decode)
  }
}

/// A resolve-link failure decoded locally; the global `APIError` stays unchanged.
struct TerminalFileLinkResolutionError: Error, LocalizedError {
  let statusCode: Int
  let code: String?
  let message: String?
  let details: TerminalFileLinkErrorDetails?

  private struct Body: Decodable {
    let code: String?
    let message: String?
    let details: TerminalFileLinkErrorDetails?
  }

  static func decode(status: Int, data: Data) -> Error? {
    // Let the client refresh credentials on 401.
    guard status != 401, let body = try? JSONDecoder().decode(Body.self, from: data),
      body.code != nil || body.message != nil else { return nil }
    let details = body.details
    return Self(statusCode: status, code: body.code, message: body.message, details: details)
  }

  /// Reasons keyed only by `code`; never inferred from the HTTP status.
  static func reason(code: String) -> String? {
    switch code {
    case "terminal_preview_project_context_unavailable": return "当前项目上下文不可用，请先刷新或检查项目配置。"
    case "terminal_preview_project_not_found": return "当前项目不存在或已被移除。"
    case "terminal_file_link_session_not_in_project": return "当前终端会话不属于该项目，请刷新后重试。"
    case "terminal_file_link_panel_context_stale": return "终端分屏布局已变化，请重新点击文件。"
    case "terminal_file_link_panel_not_found": return "终端分屏已关闭或变化，请重新点击文件。"
    case "terminal_file_link_outside_project": return "路径超出当前项目范围；项目外文件请使用绝对路径或 ~/ 路径打开。"
    case "terminal_file_link_not_found": return "文件不存在，未在当前目录或项目内找到匹配文件。"
    case "terminal_file_link_fallback_index_timeout": return "项目文件索引构建中，暂未找到该文件，请稍后重试。"
    case "terminal_file_link_invalid_path": return "无法识别此文件路径。"
    case "terminal_file_link_unsupported_format": return "暂不支持通过终端链接预览此文件格式。"
    default: return nil
    }
  }

  /// Known `code` text, else the server message as sent.
  var errorDescription: String? {
    code.flatMap(Self.reason) ?? message
  }
}
