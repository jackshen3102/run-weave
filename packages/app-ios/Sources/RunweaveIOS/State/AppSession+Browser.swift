import Foundation
import RunweaveBrowser

struct ScheduledNavigationState: Equatable {
  var targetID: String?
  var highlightedRun: String?
  var anchorRunID: String?
  var listAnchor: String?
}

@MainActor
extension AppSession {
  func clearScheduledNavigationState() {
    scheduledNavigationState = ScheduledNavigationState()
  }

  func resetConnectionBrowserIdentity(rotateTerminal: Bool = true) {
    if rotateTerminal { browserGeneration = UUID() }
    connectionBrowserGeneration = UUID()
    scheduledNavigationState = ScheduledNavigationState()
  }

  func configureBrowser() {
    browser.currentSource = { [weak self] in self?.activeBrowserSource }
    syncBrowserSession()
  }

  /// Terminal-scoped source with authorized local preview capability.
  var browserSource: BrowserContext? {
    guard authenticated, let connection, let terminal, terminalController != nil else { return nil }
    return BrowserContext(scope: [connection.scope, terminal.id], generation: browserGeneration.uuidString)
  }

  /// Connection-scoped source when no terminal is open (public HTTP(S) only; no local preview).
  var connectionBrowserSource: BrowserContext? {
    guard authenticated, let connection else { return nil }
    return BrowserContext(scope: [connection.scope], generation: connectionBrowserGeneration.uuidString)
  }

  /// Stable business connection identity that survives same-computer transport recovery.
  var connectionIdentityKey: String {
    "\(connection?.scope ?? ""):\(connectionBrowserGeneration.uuidString)"
  }

  /// Single active browser source for the entire Runweave iOS app.
  var activeBrowserSource: BrowserContext? {
    browserSource ?? connectionBrowserSource
  }

  func syncBrowserSession() {
    let nextSource = activeBrowserSource
    if browserSource != nil {
      browser.prepareLocalPreview = { [weak self] target, source in
        guard let self, self.browserSource == source, let api = self.api, let terminal = self.terminal else {
          throw CancellationError()
        }
        let generation = self.generation
        let current = { [weak self] in
          self?.generation == generation && self?.browserSource == source
        }
        let preview = try await BrowserLocalTransport(
          api: api, target: target, terminalID: terminal.id, isCurrent: current).prepare()
        guard current() else { preview.close(); throw CancellationError() }
        return preview
      }
    } else {
      browser.prepareLocalPreview = nil
    }

    if lastActiveBrowserSource != nextSource {
      lastActiveBrowserSource = nextSource
      browser.invalidate()
    }
    browserPresentation.syncSource(nextSource, browser: browser)
  }
}
