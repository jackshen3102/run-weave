import AVFoundation
import UniformTypeIdentifiers

/// AVPlayer's default HTTPS loader does not use our pinned URLSession. Keep
/// the ticket out of the player URL and fetch bounded ranges on the issuing route.
@MainActor
final class LinkVideoLoader: NSObject, @preconcurrency AVAssetResourceLoaderDelegate {
  let asset = AVURLAsset(url: URL(string: "runweave-video://preview/media")!)
  private let url: URL
  private let ticket: VideoPreviewTicket
  private let session: URLSession
  private var tasks: [ObjectIdentifier: Task<Void, Never>] = [:]

  init(url: URL, link: PublicLinkRoute, ticket: VideoPreviewTicket) {
    self.url = url
    self.ticket = ticket
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    session = URLSession(configuration: configuration, delegate: ConnectionRedirectGuard(route: link), delegateQueue: nil)
    super.init()
    asset.resourceLoader.setDelegate(self, queue: .main)
  }

  deinit { session.invalidateAndCancel() }

  func resourceLoader(_ loader: AVAssetResourceLoader,
                      shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
    let id = ObjectIdentifier(request)
    tasks[id] = Task { [weak self, session, ticket, url] in
      defer { self?.tasks[id] = nil }
      do {
        try Task.checkCancellation()
        if let info = request.contentInformationRequest {
          info.contentType = UTType(mimeType: ticket.mimeType)?.identifier
          info.contentLength = ticket.sizeBytes
          info.isByteRangeAccessSupported = true
        }
        if let data = request.dataRequest {
          var offset = data.currentOffset
          let end = data.requestsAllDataToEndOfResource ? ticket.sizeBytes
            : min(ticket.sizeBytes, data.requestedOffset + Int64(data.requestedLength))
          while offset < end {
            let last = min(offset + 512 * 1024, end) - 1
            var range = URLRequest(url: url)
            range.setValue("bytes=\(offset)-\(last)", forHTTPHeaderField: "Range")
            let (chunk, response) = try await session.data(for: range)
            try Task.checkCancellation()
            guard let http = response as? HTTPURLResponse, http.statusCode == 206,
              http.value(forHTTPHeaderField: "Content-Range") == "bytes \(offset)-\(last)/\(ticket.sizeBytes)",
              chunk.count == last - offset + 1 else { throw APIError.invalidResponse }
            data.respond(with: chunk)
            offset = last + 1
          }
        }
        request.finishLoading()
      } catch {
        if !request.isCancelled { request.finishLoading(with: error) }
      }
    }
    return true
  }

  func resourceLoader(_ loader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
    tasks.removeValue(forKey: ObjectIdentifier(request))?.cancel()
  }

  func stop() {
    asset.resourceLoader.setDelegate(nil, queue: nil)
    for task in tasks.values { task.cancel() }
    tasks.removeAll()
  }
}
