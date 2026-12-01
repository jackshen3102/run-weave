import Foundation
import SQLite3

/// Accessed only on DiagnosticStore's serial queue.
final class DiagnosticRecordDatabase {
  private let url: URL
  private var handle: OpaquePointer?

  init(directory: URL) {
    url = directory.appendingPathComponent("records.sqlite")
  }

  deinit { sqlite3_close(handle) }

  /// A database without a committed schema may be left by an interrupted migration.
  func load() throws -> [(Int64, Data)]? {
    guard FileManager.default.fileExists(atPath: url.path) else { return nil }
    try open()
    let version = try prepare("PRAGMA user_version")
    defer { sqlite3_finalize(version) }
    guard sqlite3_step(version) == SQLITE_ROW else { throw APIError.invalidResponse }
    switch sqlite3_column_int(version, 0) {
    case 0: return nil
    case 1: break
    default: throw APIError.invalidResponse
    }
    let query = try prepare("SELECT id, payload FROM records ORDER BY id")
    defer { sqlite3_finalize(query) }
    var rows: [(Int64, Data)] = []
    var bytes = 0
    var result = sqlite3_step(query)
    while result == SQLITE_ROW {
      let id = sqlite3_column_int64(query, 0)
      let length = Int(sqlite3_column_bytes(query, 1))
      bytes += length
      guard id > 0, id < Int64.max, rows.count < 2000, bytes <= 2 * 1024 * 1024,
        let data = sqlite3_column_blob(query, 1) else { throw APIError.invalidResponse }
      rows.append((id, Data(bytes: data, count: length)))
      result = sqlite3_step(query)
    }
    guard result == SQLITE_DONE else { throw APIError.invalidResponse }
    return rows
  }

  func commit(inserting: [(Int64, Data)], removing: Set<Int64>, initialize: Bool) throws {
    try open()
    try execute("BEGIN IMMEDIATE")
    do {
      if initialize {
        try execute("CREATE TABLE records (id INTEGER PRIMARY KEY, payload BLOB NOT NULL)")
        try execute("PRAGMA user_version = 1")
      }
      let delete = try prepare("DELETE FROM records WHERE id = ?")
      defer { sqlite3_finalize(delete) }
      for id in removing {
        guard sqlite3_bind_int64(delete, 1, id) == SQLITE_OK,
          sqlite3_step(delete) == SQLITE_DONE else { throw APIError.diagnosticStorageUnavailable }
        sqlite3_reset(delete)
      }
      let insert = try prepare("INSERT INTO records (id, payload) VALUES (?, ?)")
      defer { sqlite3_finalize(insert) }
      for (id, data) in inserting {
        try data.withUnsafeBytes { bytes in
          defer { sqlite3_reset(insert); sqlite3_clear_bindings(insert) }
          guard sqlite3_bind_int64(insert, 1, id) == SQLITE_OK,
            sqlite3_bind_blob(insert, 2, bytes.baseAddress, Int32(bytes.count), nil) == SQLITE_OK,
            sqlite3_step(insert) == SQLITE_DONE else { throw APIError.diagnosticStorageUnavailable }
        }
      }
      try execute("COMMIT")
    } catch {
      try? execute("ROLLBACK")
      throw error
    }
  }

  private func open() throws {
    if handle != nil { return }
    var directory = url.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try directory.setResourceValues(values)
    var db: OpaquePointer?
    let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION
    guard sqlite3_open_v2(url.path, &db, flags, nil) == SQLITE_OK else {
      sqlite3_close(db)
      throw APIError.diagnosticStorageUnavailable
    }
    // Scoped clear also removes record payloads from freed SQLite pages.
    guard sqlite3_exec(db, "PRAGMA secure_delete = ON", nil, nil, nil) == SQLITE_OK else {
      sqlite3_close(db)
      throw APIError.diagnosticStorageUnavailable
    }
    handle = db
  }

  private func execute(_ sql: String) throws {
    guard sqlite3_exec(handle, sql, nil, nil, nil) == SQLITE_OK else { throw APIError.diagnosticStorageUnavailable }
  }

  private func prepare(_ sql: String) throws -> OpaquePointer {
    var statement: OpaquePointer?
    guard sqlite3_prepare_v2(handle, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
      throw APIError.diagnosticStorageUnavailable
    }
    return statement
  }
}
