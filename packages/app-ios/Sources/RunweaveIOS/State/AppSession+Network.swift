import Foundation
import Network
import SwiftUI

extension AppSession {
  func setScenePhase(_ phase: ScenePhase) {
    recordConnection("scene.changed", ["phase": String(describing: phase)])
    terminalController?.recordScenePhase(phase)
    switch phase {
    case .active: setForeground(true)
    case .background: setForeground(false)
    // Notification Center and other temporary interruptions do not suspend the app.
    case .inactive: break
    @unknown default: setForeground(false)
    }
  }

  func handle(_ failure: Error, epoch: Int, reportFailure: Bool = true) async {
    guard generation == epoch, !Task.isCancelled, !isRequestCancellation(failure) else { return }
    if reportFailure { error = displayError(failure) }
    if case APIError.credentialsUnavailable = failure {
      authenticated = false
      overview = nil; attentionSnapshot = nil
      events?.stop()
      closeTerminal()
    } else if case APIError.refreshResultUnknown = failure {
      await prepareRelogin()
    } else if failure is URLError {
      await probe(epoch: epoch)
    }
  }

  func reconnectTerminal() async {
    guard canReconnect, let controller = terminalController else { return }
    let epoch = generation
    reconnectingTerminal = true
    defer { if generation == epoch { reconnectingTerminal = false } }
    await refresh()
    guard generation == epoch, terminalController === controller,
      authenticated, foreground, health.status == .online else { return }
    controller.connect()
  }

  func startNetworkMonitoring() {
    networkMonitor.pathUpdateHandler = { [weak self] path in
      let interfaces = [
        NWInterface.InterfaceType.wifi, .cellular, .wiredEthernet, .loopback, .other,
      ]
      .filter { path.usesInterfaceType($0) }.map { String(describing: $0) }.joined(separator: ",")
      let signature = "\(path.status)-\(interfaces)-\(path.isExpensive)-\(path.isConstrained)"
      let reachable = path.status == .satisfied
      Task { @MainActor [weak self] in
        self?.networkChanged(path: path, signature: signature, reachable: reachable)
      }
    }
    networkMonitor.start(queue: DispatchQueue(label: "com.runweave.native.network"))
  }

  func networkChanged(path: NWPath, signature: String, reachable: Bool) {
    let previous = networkSignature
    guard networkPath != path else { return }
    networkPath = path
    networkSignature = signature
    recordConnection(
      "network.path.changed", ["path": signature, "previousPath": previous ?? "unknown"])
    // A path notification is a hint, not proof that an existing transport failed.
    guard reachable, foreground, connection != nil, previous != nil || health.status == .offline else {
      return
    }
    resumeTask?.cancel()
    resumeTask = Task { [weak self] in
      guard let self else { return }
      // A cancelled notification waiter never cancels the session-owned recovery.
      // Check its delivered connection instead of forcing another route selection.
      if let recovery = self.routeRecoveryTask { await recovery.value }
      guard self.foreground, !self.routeLoginRequired, !Task.isCancelled else { return }
      let epoch = self.generation
      if await self.preferLocalRoute(epoch: epoch) { return }
      await self.probe(epoch: epoch)
      guard self.generation == epoch, self.foreground, self.authenticated,
        self.health.status == .online, !Task.isCancelled else { return }
      // HTTP and WebSocket liveness are separate. Preserve healthy sockets and
      // in-flight writes; only repair a socket that cannot answer on this path.
      async let eventsCheck: Void? = self.events?.recoverAfterNetworkChange()
      async let terminalCheck: Void? = self.terminalController?.recoverAfterNetworkChange()
      _ = await (eventsCheck, terminalCheck)
    }
  }

  func preferLocalRoute(epoch: Int) async -> Bool {
    guard let path = networkPath, path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet),
      !writing, !replacingTransport, await routeResolver?.localRouteAvailable() == true,
      !Task.isCancelled, foreground, generation == epoch, !writing, !replacingTransport else { return false }
    await reconnectRoutes()
    return true
  }

  func recordConnection(_ message: String, _ details: [String: String] = [:]) {
    guard let api else { return }
    var fields = details
    fields["generation"] = String(generation)
    fields["foreground"] = String(foreground)
    DiagnosticStore.shared.append(scope: api.connectionID, .connection(message, details: fields))
  }

  func scheduleProbe(epoch: Int) {
    guard !routeLoginRequired, let computer = connection,
      !computer.routes.isEmpty, computer.automatic || computer.fixedRouteID != nil else { return }
    probeTask?.cancel()
    probeTask = Task { [weak self] in
      guard let self else { return }
      let delays = [5, 15, 30]
      var attempt = 0
      while !Task.isCancelled {
        let delay = delays[min(attempt, delays.count - 1)]
        self.recordConnection(
          "health.retry.scheduled",
          ["retry": String(attempt + 1), "retryDelayMs": String(delay * 1000)])
        attempt = min(attempt + 1, delays.count - 1)
        do { try await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000) } catch { return }
        guard self.foreground, self.connection != nil else { return }
        await self.reconnectRoutes()
        guard !Task.isCancelled else { return }
        if self.health.status == .online {
          self.probeTask = nil
          return
        }

      }
    }
  }

}
