import Foundation

struct UploadedAttachment: Decodable { let filePath: String }

extension APIClient {
  func uploadFile(terminalID: String, data: Data, fileName: String) async throws -> String {
    let value: UploadedAttachment = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(terminalID))/clipboard-file", method: "POST",
      body: ["fileName": fileName, "dataBase64": data.base64EncodedString()],
      retryUnauthorized: false)
    guard value.filePath.hasPrefix("/"), !value.filePath.contains("\0") else {
      throw APIError.invalidResponse
    }
    return value.filePath
  }

  func uploadImage(terminalID: String, data: Data, mimeType: String) async throws -> String {
    let value: UploadedAttachment = try await authorized(
      "/api/terminal/session/\(Self.pathComponent(terminalID))/clipboard-image", method: "POST",
      body: ["mimeType": mimeType, "dataBase64": data.base64EncodedString()],
      retryUnauthorized: false)
    guard !value.filePath.isEmpty, !value.filePath.contains("\0") else {
      throw APIError.invalidResponse
    }
    return value.filePath
  }
}
