import IOSDiagnostics
import Foundation

/// A single serial writer owns the bounded on-disk ring. Callers never perform file I/O on MainActor.
final class DiagnosticStore: @unchecked Sendable {
  static let shared = DiagnosticStore()
  static let analyticsScope = "app:clarity"
  struct Snapshot {
    let records: [DiagnosticRecord]
    let persistenceError: String?
  }
  private struct Stored: Codable {
    enum CodingKeys: String, CodingKey { case scope, record }
    var id: Int64 = 0
    let scope: String
    let record: DiagnosticRecord
  }
  private let queue = DispatchQueue(label: "com.runweave.native.diagnostics", qos: .utility)
  private let legacyFile: URL
  private let database: DiagnosticRecordDatabase
  private var initialized = false
  private var dirty = false
  private var removeLegacyFile = false
  private var persistedIDs = Set<Int64>()
  private var nextID: Int64 = 1
  private var loaded = false
  private var records: [Stored] = []
  private var sizes: [Int] = []
  private var bytes = 2
  private var pending: DispatchWorkItem?
  private var persistenceError: String?
  private var preserveUnreadableFile = false

  private init() {
    let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let directory = root.appendingPathComponent("NativeDiagnostics")
    legacyFile = directory.appendingPathComponent("records.json")
    database = DiagnosticRecordDatabase(directory: directory)
  }

  func append(scope: String, _ record: DiagnosticRecord) {
    queue.async {
      self.load()
      let entry = Stored(id: self.nextID, scope: scope, record: record)
      guard let encoded = try? JSONEncoder().encode(entry), encoded.count < 256 * 1024 else {
        return
      }
      self.nextID += 1
      self.dirty = true
      self.records.append(entry)
      self.sizes.append(encoded.count + 1)
      self.bytes += encoded.count + 1
      self.trim()
      guard self.pending == nil else { return }
      let work = DispatchWorkItem {
        self.pending = nil
        self.save()
      }
      self.pending = work
      self.queue.asyncAfter(deadline: .now() + 0.25, execute: work)
    }
  }

  /// App analytics spans connections; a nil scope exports only those app-wide records.
  func snapshot(scope: String?) async -> Snapshot {
    let actions = await ClientDiagnostics.snapshot().map { item in
      var fields = item.context
      fields["operationId"] = item.operationID
      fields["relatedOperationId"] = item.relatedOperationID
      fields["stage"] = item.stage.rawValue
      fields["elapsedMs"] = String(item.elapsedMs)
      fields["failureCode"] = item.failureCode
      fields["errorDomain"] = item.errorDomain
      fields["errorCode"] = item.errorCode.map(String.init)
      return DiagnosticRecord(at: item.at, source: "native-ios:action", message: item.action.rawValue, details: fields)
    }
    let actionPersistenceFailed = await ClientDiagnostics.persistenceFailed()
    return await withCheckedContinuation { continuation in
      queue.async {
        self.load()
        self.save()
        continuation.resume(
          returning: Snapshot(
            records: self.records.filter { $0.scope == scope || $0.scope == Self.analyticsScope }.map { stored in
              var details = stored.record.details
              if stored.scope == Self.analyticsScope {
                details["scope"] = "app"
              } else {
                details["connectionId"] = stored.scope
              }
              details["client"] = "native-ios"
              return DiagnosticRecord(
                at: stored.record.at, source: stored.record.source,
                message: stored.record.message, details: details)
            } + actions,
            persistenceError: self.persistenceError ?? (actionPersistenceFailed ? "操作诊断仅保存在内存中，持久化不可用" : nil)))
      }
    }
  }

  func clear(scope: String?) async throws {
    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      queue.async {
        self.load()
        guard !self.preserveUnreadableFile else {
          // A connection-scoped clear cannot safely erase an unreadable file containing other connections.
          continuation.resume(throwing: APIError.diagnosticStorageUnavailable)
          return
        }
        let previousCount = self.records.count
        self.records.removeAll { $0.scope == scope || $0.scope == Self.analyticsScope }
        self.dirty = self.dirty || self.records.count != previousCount
        self.recount()
        self.save()
        if self.persistenceError != nil {
          continuation.resume(throwing: APIError.diagnosticStorageUnavailable)
        } else {
          continuation.resume()
        }
      }
    }
    try await ClientDiagnostics.clear()
  }

  func flush() async {
    await withCheckedContinuation { continuation in
      queue.async {
        self.load()
        self.save()
        continuation.resume()
      }
    }
  }

  private func load() {
    guard !loaded else { return }
    loaded = true
    do {
      removeLegacyFile = FileManager.default.fileExists(atPath: legacyFile.path)
      if let rows = try database.load() {
        records = try rows.map { id, data in
          var entry = try JSONDecoder().decode(Stored.self, from: data)
          entry.id = id
          return entry
        }
        initialized = true
        persistedIDs = Set(records.map(\.id))
      } else if removeLegacyFile {
        let size = try legacyFile.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size <= 2 * 1024 * 1024 else { throw APIError.invalidResponse }
        records = try JSONDecoder().decode([Stored].self, from: Data(contentsOf: legacyFile))
        for index in records.indices { records[index].id = Int64(index + 1) }
        dirty = true
      }
      nextID = (records.last?.id ?? 0) + 1
      recount()
      trim()
      dirty = dirty || records.count != persistedIDs.count
    } catch {
      preserveUnreadableFile = true
      persistenceError = "持久日志读取失败，原文件已保留；当前仅记录在内存中"
    }
  }

  private func recount() {
    sizes = records.map { ((try? JSONEncoder().encode($0).count) ?? 0) + 1 }
    bytes = 2 + sizes.reduce(0, +)
  }
  private func trim() {
    let countLimit = persistenceError == nil ? 2000 : 300
    let byteLimit = persistenceError == nil ? 2 * 1024 * 1024 : 256 * 1024
    // Reserve half the ring for connection/lifecycle evidence, including while output is busy.
    let isConnection: (Stored) -> Bool = {
      $0.record.source == "native-ios:connection"
        || ($0.record.source == "native-ios:terminal"
          && ($0.record.message == "connected"
            || ["socket.", "connection.", "recovery.", "scene."].contains(where: $0.record.message.hasPrefix)))
    }
    var regularCount = records.filter { !isConnection($0) }.count
    var regularBytes = zip(records, sizes).reduce(0) { $0 + (isConnection($1.0) ? 0 : $1.1) }
    while regularCount > countLimit / 2 || regularBytes > byteLimit / 2 {
      guard let index = records.firstIndex(where: { !isConnection($0) }) else { break }
      regularCount -= 1
      regularBytes -= sizes[index]
      bytes -= sizes.remove(at: index)
      records.remove(at: index)
    }
    while records.count > countLimit || bytes > byteLimit {
      guard !records.isEmpty else { break }
      records.removeFirst()
      bytes -= sizes.removeFirst()
    }
  }
  private func save() {
    guard !preserveUnreadableFile, dirty || removeLegacyFile else { return }
    do {
      if dirty {
        let retained = Set(records.map(\.id))
        let inserts = try records.filter { !persistedIDs.contains($0.id) }.map {
          ($0.id, try JSONEncoder().encode($0))
        }
        try database.commit(inserting: inserts, removing: persistedIDs.subtracting(retained), initialize: !initialized)
        persistedIDs = retained
        initialized = true
        dirty = false
      }
      if removeLegacyFile {
        try FileManager.default.removeItem(at: legacyFile)
        removeLegacyFile = false
      }
      persistenceError = nil
    } catch {
      persistenceError = "持久日志写入失败，当前仅记录在内存中"
      trim()
      dirty = true
    }
  }
}

extension DiagnosticRecord {
  static func terminal(_ event: [String: Any]) -> DiagnosticRecord? {
    guard let name = event["event"] as? String, let at = event["at"] as? String else { return nil }
    let allowed = [
      "terminalSessionId", "generation", "uptime", "queuedBytes", "renderer", "rendererVersion",
      "bytes", "cols", "rows", "mode", "appVersion", "deltaRows", "widthPoints", "heightPoints",
      "client", "connectionId", "backendVersion", "displayScale",
      "attemptId", "errorDomain", "errorCode", "underlyingDomain", "underlyingCode", "closeCode",
      "retry", "retryDelayMs", "receivedBytes", "consumedBytes", "outputFrames", "consumeFrames",
      "committedOffset", "streamId",
      "paneId", "lineCount", "sourceCols", "dirty", "reason", "owner", "copyMode", "status", "steps", "phase",
      "app_version", "app_build", "build_id", "source_revision", "source_state",
    ]
    var details: [String: String] = [:]
    for key in allowed { if let value = event[key] { details[key] = String(describing: value) } }
    return DiagnosticRecord(at: at, source: "native-ios:terminal", message: name, details: details)
  }

  static func connection(_ message: String, details: [String: String] = [:], error: Error? = nil) -> DiagnosticRecord {
    native(source: "native-ios:connection", message: message, details: details, error: error)
  }

  static func analytics(_ message: String, details: [String: String]) -> DiagnosticRecord {
    native(source: "native-ios:clarity", message: message, details: details)
  }

  private static func native(source: String, message: String, details: [String: String], error: Error? = nil) -> DiagnosticRecord {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var fields = details
    if let error { fields.merge(errorFields(error)) { _, next in next } }
    fields["uptime"] = String(ProcessInfo.processInfo.systemUptime)
    fields["appVersion"] = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown"
    fields.merge(AppBuildMetadata.fields) { _, next in next }
    return DiagnosticRecord(at: formatter.string(from: Date()), source: source, message: message, details: fields)
  }

  // Domain/code are actionable; localized descriptions and userInfo may contain URLs or secrets.
  static func errorFields(_ error: Error) -> [String: String] {
    let value = error as NSError
    var fields = ["errorDomain": value.domain, "errorCode": String(value.code)]
    if let underlying = value.userInfo[NSUnderlyingErrorKey] as? NSError {
      fields["underlyingDomain"] = underlying.domain
      fields["underlyingCode"] = String(underlying.code)
    }
    return fields
  }
}
