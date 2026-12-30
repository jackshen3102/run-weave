import IOSDiagnostics
import RunweaveBrowser
import Foundation
import SwiftUI

/// Owns one client's socket. Closing it never deletes or interrupts the remote runtime.
@MainActor
public final class SessionController: ObservableObject {
  public let surface = SwiftTermSurface()
  @Published public private(set) var connectionStatus = "未连接"
  @Published public private(set) var runtimeKind: String?
  @Published public private(set) var runtimeStatus: String? { didSet { updateCanSend() } }
  // Transport accounting is not presentation state. Output must not invalidate menus or editors.
  public let outputMetrics = TerminalOutputMetrics()
  public var receivedBytes: Int { outputMetrics.receivedBytes }
  public var queuedBytes: Int { outputMetrics.queuedBytes }
  @Published public private(set) var failure: String?
  @Published public private(set) var notice: String?
  @Published public private(set) var inputBusy = false { didSet { updateCanSend() } }
  @Published public private(set) var canSend = false
  @Published private(set) var metadata: Metadata?
  @Published private(set) var scrolledBack = false
  @Published private(set) var scrollPositionKnown = true
  public private(set) lazy var localHistory = LocalHistoryScrollController(
    liveSurface: surface,
    fetchScrollback: { [weak self] in
      guard let self else { throw CancellationError() }
      return try await self.api.terminalAnsiScrollback(id: self.terminalID)
    },
    record: { [weak self] event, extra in self?.record(event, extra: extra) }
  )
  public var isShowingLocalHistory: Bool { localHistory.isShowingLocalHistory }
  public var canReturnToBottomLocally: Bool { localHistory.isShowingLocalHistory && !(scrollTransport.state?.copyMode ?? false) }
  private lazy var scrollTransport = TerminalScrollTransport(surface: surface,
    canSend: { [weak self] in self?.canSend ?? false }, send: { [weak self] in self?.send($0) },
    record: { [weak self] event, extra in self?.record(event, extra: extra) })
  private var tmuxScrollRows = 0
  private var localAtBottom = true
  public private(set) var events: [[String: Any]] = []
  func clearDiagnosticEvents() { events.removeAll() }
  func recordUserAction(_ action: String) { record("action.\(action)") }

  func recordScenePhase(_ phase: ScenePhase) {
    switch phase {
    case .active: record("scene.active"); Task { await QualityDiagnosticsUploader.shared.register(api) }
    case .inactive: record("scene.inactive")
    case .background: record("scene.background")
    @unknown default: record("scene.unknown")
    }
  }
  private var api: APIClient
  private let terminalID: String
  private let readOnly: Bool
  private var generation = 0
  private var task: Task<Void, Never>?
  private var inputTask: Task<Void, Never>?
  private var commandTask: Task<Void, Error>?
  private var noticeTask: Task<Void, Never>?
  private var socket: URLSessionWebSocketTask?
  private let networking = URLSession(configuration: .ephemeral)
  private var connected = false { didSet { updateCanSend() } }
  private var hasSnapshot = false { didSet { updateCanSend() } }
  private var stopped = true { didSet { updateCanSend() } }
  private struct OutputFrame {
    let bytes: [UInt8]
    let cursor: TerminalOutputCursor?
    var size: (Int, Int)? = nil
  }
  private var queue: [OutputFrame] = []
  private let resumeClientID = UUID().uuidString
  private var committedCursor: TerminalOutputCursor?
  private var receivedCursor: TerminalOutputCursor?
  private var cursorValid = false
  private var drainTask: Task<Void, Never>?
  private var drainGeneration = 0
  private var size: (Int, Int)?
  private var sentSize: (Int, Int)?
  private static let highWater = 1024 * 1024
  private var outputLogAt = ProcessInfo.processInfo.systemUptime
  private var outputLogCounters: [String: Int] = [:]

  private func updateCanSend() {
    let next = !readOnly && connected && hasSnapshot && !stopped && !inputBusy && runtimeStatus != "exited"
    if canSend != next { canSend = next }
    if !next { surface.cancelScroll() }
  }

  public var openFileRequested: ((TerminalFileTap) -> Void)?
  public var openLinkRequested: ((BrowserOpenIntent) -> Void)?

  public init(api: APIClient, terminalID: String, readOnly: Bool = false) {
    self.api = api
    self.terminalID = terminalID
    self.readOnly = readOnly
    Task { await QualityDiagnosticsUploader.shared.register(api) }
    surface.openFileRequested = { [weak self] tap in self?.openFileRequested?(tap) }
    surface.openLinkRequested = { [weak self] intent in self?.openLinkRequested?(intent) }
    localHistory.openFileRequested = { [weak self] tap in self?.openFileRequested?(tap) }
    localHistory.openLinkRequested = { [weak self] intent in self?.openLinkRequested?(intent) }
    localHistory.onStateChanged = { [weak self] in self?.updateScrollState() }
    surface.canUseLocalHistoryScroll = { [weak self] in self?.localHistory.canUseLocalHistoryScroll(runtimeKind: self?.runtimeKind) ?? false }
    surface.beginLocalHistoryScroll = { [weak self] dy in self?.localHistory.beginGesture(deltaY: dy, runtimeKind: self?.runtimeKind) ?? false }
    surface.updateLocalHistoryScroll = { [weak self] dy in self?.localHistory.updateGesture(deltaY: dy) }
    surface.endLocalHistoryScroll = { [weak self] vy in self?.localHistory.endGesture(velocityY: vy) }
    surface.rawInput = { [weak self] bytes in
      guard let text = String(bytes: bytes, encoding: .utf8) else { return }
      self?.sendRaw(text)
    }
    surface.isTmux = { [weak self] in self?.runtimeKind == "tmux" }
    surface.scrollSensitivity = { [weak self] in
      AgentProvidersCatalog.fallback.scrollSensitivity(for: self?.metadata?.activeCommand)
    }
    surface.tmuxScroll = { [weak self] input, rows in
      guard let self, self.canSend else { return false }
      self.sendRaw(input)
      self.tmuxScrollRows = max(0, self.tmuxScrollRows + rows)
      self.updateScrollState()
      self.record("scroll.tmux", extra: ["deltaRows": rows])
      return true
    }
    surface.scrollState = { [weak self] position in
      guard let self else { return }
      self.localAtBottom = !self.surface.terminalView.canScroll || position >= 1
      self.updateScrollState()
    }
    surface.viewportChanged = { [weak self] cols, rows in
      if let self, let size = self.size, size != (cols, rows) {
        self.committedCursor = nil; self.cursorValid = false
      }
      self?.size = (cols, rows); self?.sendSize()
    }
  }

  func applyTheme(dark: Bool) { surface.applyTheme(dark: dark); localHistory.applyTheme(dark: dark) }
  func setViewportActive(_ active: Bool) { localHistory.isViewportActive = active }

  private func updateScrollState() {
    let nextKnown = localHistory.isShowingLocalHistory || scrollTransport.positionKnown
    if scrollPositionKnown != nextKnown { scrollPositionKnown = nextKnown }
    let remoteScrolledBack = scrollTransport.enabled ? (scrollTransport.state?.copyMode ?? false) : (!localAtBottom || tmuxScrollRows >= 4)
    let next = localHistory.isShowingLocalHistory || remoteScrolledBack
    if scrolledBack != next { scrolledBack = next }
  }

  func replaceTransport(_ next: APIClient) {
    disconnect()
    api = next
  }

  func recoverAfterNetworkChange() async {
    // Protocol/authentication failures still require their existing explicit retry.
    guard !(stopped && failure != nil) else { return }
    let epoch = generation
    if let socket {
      let responsive = await WebSocketLiveness.check(socket)
      guard generation == epoch, self.socket === socket, !Task.isCancelled else { return }
      if responsive { return }
      // Wake the existing receive/retry loop. connect() would also cancel an
      // independent HTTP input whose acknowledgement may still be in flight.
      socket.cancel(with: .goingAway, reason: nil)
      return
    }
    guard task == nil, !Task.isCancelled else { return }
    connect()
  }

  private var connectionDiagnostics: ClientDiagnosticOperation?
  private var supportsExitCopyModeOnInput = false

  public func connect() {
    disconnect()
    stopped = false
    surface.setActive(true)
    failure = nil
    let epoch = generation
    task = Task { [weak self] in
      guard let self else { return }
      var retries = 0
      var recoveryRetries = 0
      while !Task.isCancelled && !self.stopped && self.generation == epoch {
        let attemptID = UUID().uuidString
        let action = ClientDiagnosticOperation(.connectionRecover, observer: QualityDiagnosticsUploader.shared.observer(api: self.api, terminalID: self.terminalID, attemptID: attemptID))
        self.connectionDiagnostics = action
        var connectedAt: TimeInterval?
        self.record("socket.connecting", extra: ["attemptId": attemptID, "retry": retries])
        do {
          self.connectionStatus = retries == 0 ? "连接中" : "重新连接中"
          action.stage(.requestStarted)
          let ticket = try await self.api.terminalTicket(id: self.terminalID)
          guard self.generation == epoch, !Task.isCancelled else { return }
          self.record("ticket.acquired")
          let ws = self.networking.webSocketTask(
            with: self.api.connectionSocketRequest(try self.api.webSocketURL(
              terminalID: self.terminalID, ticket: ticket, resumeClientID: self.resumeClientID,
              resumeStreamID: self.committedCursor?.streamId,
              resumeOffset: self.committedCursor?.offset,
              cols: self.size?.0, rows: self.size?.1), attemptID: attemptID))
          ws.maximumMessageSize = 2 * Self.highWater
          self.socket = ws
          self.connected = false
          self.hasSnapshot = false
          self.sentSize = nil
          ws.resume()
          while !Task.isCancelled, self.socket === ws {
            let message = try await ws.receive()
            guard self.generation == epoch, self.socket === ws else { return }
            let bytes: Data
            switch message {
            case .string(let text): bytes = Data(text.utf8)
            case .data(let data): bytes = data
            @unknown default: throw APIError.invalidResponse
            }
            do { try self.consume(JSONDecoder().decode(TerminalMessage.self, from: bytes), attemptID: attemptID) } catch {
              self.halt("终端协议错误，连接已停止")
              return
            }
            if self.stopped { return }
            if self.connected {
              if connectedAt == nil { connectedAt = ProcessInfo.processInfo.systemUptime }
            }
          }
        } catch {
          guard self.generation == epoch, !Task.isCancelled, !self.stopped else { return }
          let closeCode = self.socket?.closeCode.rawValue
          // A send failure can clear connected after this attempt was already confirmed.
          self.connectionDiagnostics?.stage(.failed, error: error,
            failureCode: QualityDiagnosticsUploader.connectionFailureCode(closeCode: closeCode, error: error))
          self.connectionDiagnostics = nil
          self.connected = false
          var details: [String: Any] = DiagnosticRecord.errorFields(error).mapValues { $0 as Any }
          details["attemptId"] = attemptID
          details["closeCode"] = closeCode ?? 0
          self.record("socket.disconnected", extra: details)
          self.socket?.cancel(with: .goingAway, reason: nil)
          self.socket = nil
          self.clearQueue()
          if let connectedAt, ProcessInfo.processInfo.systemUptime - connectedAt >= 30 {
            retries = 0
            recoveryRetries = 0
          }
          if closeCode == 1013 { recoveryRetries += 1 }
          if closeCode == 1008 || closeCode == 1011 || recoveryRetries > 3 {
            self.halt("终端恢复已停止，请在网络稳定后手动重连")
            return
          }
          if let error = error as? APIError {
            switch error {
            case .http(408), .http(429), .http(500), .http(502), .http(503), .http(504):
              break // Ticket requests are safe to retry after transient service failures.
            default:
              self.halt(error.localizedDescription)
              return
            }
          }
          self.connectionStatus = "离线"
          retries += 1
          let delay = min(30, max(retries * 2, recoveryRetries * 5))
          self.record("socket.retry.scheduled", extra: ["attemptId": attemptID, "retry": retries, "retryDelayMs": delay * 1000])
          try? await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000)
        }
      }
    }
  }

  public func disconnect() {
    surface.cancelScroll()
    localHistory.resetForDisconnect()
    scrollTransport.reset()
    connectionDiagnostics?.stage(.cancelled)
    connectionDiagnostics = nil
    flushOutputLog()
    if !stopped { record("socket.stopped", extra: ["closeCode": 1000]) }
    generation += 1
    stopped = true
    connected = false
    task?.cancel()
    task = nil
    inputTask?.cancel()
    inputTask = nil
    commandTask?.cancel()
    commandTask = nil
    clearNotice()
    inputBusy = false
    socket?.cancel(with: .normalClosure, reason: nil)
    socket = nil
    clearQueue()
    surface.setActive(false)
    connectionStatus = "已断开"
  }

  public func sendRaw(_ text: String) {
    guard canSend else { return }
    if localHistory.isShowingLocalHistory { localHistory.exitLocalHistory(reason: "input_submitted"); updateScrollState() }
    send(["type": "input", "data": text])
  }

  public func sendVerificationLine(_ text: String) {
    performInput(text, mode: "line", returnToBottom: false)
  }

  public func returnToBottom() {
    if localHistory.isShowingLocalHistory {
      localHistory.exitLocalHistory(reason: "return_to_bottom")
      updateScrollState()
      if !(scrollTransport.state?.copyMode ?? false) || !canSend { return }
    }
    guard canSend else { return }
    if runtimeKind == "tmux" {
      performInput("", mode: "tmux_exit_copy_mode", returnToBottom: true)
    } else if runtimeKind == "pty" {
      surface.terminalView.scroll(toPosition: 1); scrolledBack = false
    }
  }

  private func performInput(_ text: String, mode: String, returnToBottom: Bool) {
    guard canSend else { return }
    inputTask = Task { [weak self] in
      guard let self else { return }
      do {
        try await self.sendCommand(text, mode: mode)
        if returnToBottom {
          self.tmuxScrollRows = 0
          self.localAtBottom = true
          self.scrolledBack = false
          self.surface.terminalView.scroll(toPosition: 1)
          if self.scrollTransport.enabled { self.send(["type": "request-status"]) }
          self.record("scroll.live")
        }
      } catch {
        // sendCommand exposes the failure; verification never retries.
      }
    }
  }

  func sendCommand(_ text: String, mode: String, recordQuickInput: Bool? = nil,
    submitKey: TerminalPromptSubmitKey? = nil, diagnostics: ClientDiagnosticOperation? = nil) async throws {
    let action = diagnostics ?? ClientDiagnosticOperation(.terminalSend, observer: QualityDiagnosticsUploader.shared.observer(api: api, terminalID: terminalID))
    guard canSend else { action.stage(.rejected); throw APIError.offline }
    let epoch = generation
    inputBusy = true
    failure = nil
    let exitsCopyMode = runtimeKind == "tmux" && mode != "tmux_exit_copy_mode"
    let exitOnInput = exitsCopyMode && supportsExitCopyModeOnInput
    var submissionStarted = false
    let operation = Task {
      if exitsCopyMode && !exitOnInput {
        // Older backends need a separate request even when local scroll state looks live.
        try await api.terminalInput(id: terminalID, data: "", mode: "tmux_exit_copy_mode")
      }
      guard generation == epoch, !Task.isCancelled else { throw CancellationError() }
      submissionStarted = true
      action.stage(.requestStarted)
      try await api.terminalInput(id: terminalID, data: text, mode: mode, recordQuickInput: recordQuickInput,
        submitKey: submitKey, operationID: action.id, exitCopyMode: exitOnInput)
    }
    commandTask = operation
    defer {
      if generation == epoch {
        inputBusy = false
        commandTask = nil
      }
    }
    do {
      try await operation.value
      action.stage(.confirmed)
      guard generation == epoch, !Task.isCancelled else { throw APIError.inputResultUnknown }
      if exitsCopyMode {
        if localHistory.isShowingLocalHistory { localHistory.exitLocalHistory(reason: "input_submitted") }
        tmuxScrollRows = 0; localAtBottom = true; scrolledBack = false
        surface.terminalView.scroll(toPosition: 1); updateScrollState()
      }
      record("input.accepted", extra: ["mode": mode])
    } catch {
      if generation != epoch || Task.isCancelled {
        // Cancellation cannot retract a command already submitted to the backend.
        guard submissionStarted else { action.stage(.cancelled); throw CancellationError() }
        action.stage(.unknown, error: error)
        record("input.unconfirmed", extra: ["mode": mode, "reason": "transport_changed"])
        throw APIError.inputResultUnknown
      }
      if let api = error as? APIError, case .http(let status) = api, (400..<500).contains(status), status != 408 {
        action.stage(.failed, error: error, failureCode: "HTTP_\(status)")
      } else { action.stage(submissionStarted ? .unknown : .failed, error: error) }
      failure = displayInputError(error)
      record("input.unconfirmed", extra: ["mode": mode])
      throw error
    }
  }

  public func dispose() {
    openFileRequested = nil
    openLinkRequested = nil
    disconnect()
    localHistory.dispose()
    surface.dispose()
    networking.invalidateAndCancel()
  }

  private func consume(_ message: TerminalMessage, attemptID: String) throws {
    switch message {
    case .connected(let id, let kind, let recovery, let supportsScroll, let exitOnInput):
      scrollTransport.reset()
      scrollTransport.enabled = kind == "tmux" && supportsScroll
      localHistory.handleConnected(runtimeKind: kind)
      updateScrollState()
      guard id == terminalID else { throw APIError.invalidResponse }
      supportsExitCopyModeOnInput = exitOnInput
      connected = true
      connectionDiagnostics?.stage(.confirmed)
      connectionDiagnostics?.stage(.stateUpdated)
      connectionDiagnostics = nil
      runtimeKind = kind
      if recovery?.mode == .resume {
        guard committedCursor != nil else { throw APIError.invalidResponse }
        receivedCursor = committedCursor
        hasSnapshot = true
        localHistory.markDirty(runtimeKind: kind)
        record("recovery.resume")
      } else {
        if committedCursor != nil {
          showNotice("断线较久或输出已超出恢复窗口，已同步当前屏幕；未回放旧输出")
        }
        committedCursor = nil
        receivedCursor = nil
        cursorValid = false
        record("recovery.snapshot")
      }
      connectionStatus = "已连接"
      record("connected", extra: ["attemptId": attemptID])
      sendSize()
    case .scrollState(let state):
      scrollTransport.receive(state)
      localHistory.updateScrollState(state, runtimeKind: runtimeKind)
      updateScrollState()
    case .snapshot(let text, let bracketed, let cursor, let cols, let rows):
      guard connected else { throw APIError.invalidResponse }
      clearQueue()
      guard cursor == nil || (cursor!.offset >= 0 && !cursor!.streamId.isEmpty) else {
        throw APIError.invalidResponse
      }
      if let cols, let rows, !(2...500).contains(cols) || !(1...200).contains(rows) {
        throw APIError.invalidResponse
      }
      committedCursor = nil
      receivedCursor = cursor
      cursorValid = cursor != nil
      surface.reset()
      tmuxScrollRows = 0
      localAtBottom = true
      scrolledBack = false
      hasSnapshot = true
      localHistory.handleInitialSnapshot(runtimeKind: runtimeKind)
      let modes = bracketed.map { $0 ? "\u{1b}[?2004h" : "\u{1b}[?2004l" } ?? ""
      enqueue(
        text + modes, event: "snapshot", cursor: cursor,
        snapshotSize: cols.flatMap { col in rows.map { (col, $0) } })
    case .output(let text, let range):
      guard hasSnapshot else { throw APIError.invalidResponse }
      var cursor: TerminalOutputCursor?
      if let range {
        guard let receivedCursor, range.streamId == receivedCursor.streamId,
          range.fromOffset == receivedCursor.offset, range.fromOffset >= 0,
          range.toOffset >= range.fromOffset,
          range.toOffset - range.fromOffset == text.utf8.count, text.utf8.count <= 65536
        else { throw APIError.invalidResponse }
        cursor = TerminalOutputCursor(streamId: range.streamId, offset: range.toOffset)
      } else {
        committedCursor = nil
        cursorValid = false
      }
      receivedCursor = cursor
      localHistory.markDirty(runtimeKind: runtimeKind)
      enqueue(text, event: "output", cursor: cursor)
    case .status(let status, _):
      if runtimeStatus != status { runtimeStatus = status }
      record("runtime.status")
    case .exit:
      runtimeStatus = "exited"
      record("runtime.exit")
    case .metadata(let cwd, let activeCommand):
      let next = Metadata(cwd: cwd, activeCommand: activeCommand)
      if metadata != next { metadata = next }
      record("metadata")
    case .notice(let message):
      showNotice(message)
      record("runtime.notice")
    case .error: halt("终端服务返回错误，请查看后端诊断")
    case .unknown: record("protocol.unknown")
    }
  }

  private func showNotice(_ message: String) {
    noticeTask?.cancel(); notice = message; let epoch = generation
    noticeTask = Task { [weak self] in
      do { try await Task.sleep(nanoseconds: 5_000_000_000) } catch { return }
      guard let self, self.generation == epoch else { return }
      self.notice = nil; self.noticeTask = nil
    }
  }

  private func clearNotice() { noticeTask?.cancel(); noticeTask = nil; notice = nil }

  private func clearQueue() {
    drainGeneration += 1; drainTask?.cancel(); drainTask = nil
    queue.removeAll(keepingCapacity: false); outputMetrics.clearQueued(); receivedCursor = committedCursor
  }

  private func halt(_ message: String) {
    disconnect(); failure = message; connectionStatus = "连接停止"; record("connection.halted")
  }

  private func enqueue(_ text: String, event: String, cursor: TerminalOutputCursor? = nil, snapshotSize: (Int, Int)? = nil) {
    let bytes = Array(text.utf8)
    guard queuedBytes + bytes.count <= Self.highWater, queue.count < 8192 else {
      halt("输出积压超过 1 MiB，需要重同步；连接已停止"); return
    }
    outputMetrics.addReceived(bytes.count); outputMetrics.addQueued(bytes.count)
    queue.append(OutputFrame(bytes: bytes, cursor: cursor, size: snapshotSize))
    record(event, bytes: bytes.count)
    guard drainTask == nil else { return }
    let epoch = generation; let drainEpoch = drainGeneration
    drainTask = Task { [weak self] in
      guard let self else { return }
      while !Task.isCancelled, self.generation == epoch, self.drainGeneration == drainEpoch, !self.queue.isEmpty {
        let next = self.queue.removeFirst()
        let terminal = self.surface.terminalView.getTerminal()
        let localSize = (terminal.cols, terminal.rows)
        if let size = next.size { terminal.resize(cols: size.0, rows: size.1) }
        self.surface.feed(next.bytes)
        if next.size != nil { terminal.resize(cols: localSize.0, rows: localSize.1) }
        self.committedCursor = self.cursorValid ? next.cursor : nil
        self.outputMetrics.addQueued(-next.bytes.count); self.record("consume", bytes: next.bytes.count)
        await Task.yield()
      }
      if self.generation == epoch, self.drainGeneration == drainEpoch { self.drainTask = nil }
    }
  }

  private func sendSize() {
    guard !readOnly, connected, let size, size.0 > 0, size.1 > 0 else { return }
    if let sentSize, sentSize == size { return }
    sentSize = size
    record("resize", extra: [
      "cols": size.0, "rows": size.1, "widthPoints": surface.view.bounds.width,
      "heightPoints": surface.view.bounds.height, "displayScale": surface.view.traitCollection.displayScale,
    ])
    send(["type": "resize", "cols": size.0, "rows": size.1])
  }

  private func send(_ payload: [String: Any]) {
    guard let socket, let data = try? JSONSerialization.data(withJSONObject: payload),
      let text = String(data: data, encoding: .utf8) else { return }
    let epoch = generation
    socket.send(.string(text)) { [weak self] error in
      guard error != nil else { return }
      Task { @MainActor in
        guard let self, self.generation == epoch, self.socket === socket else { return }
        let isInput = payload["type"] as? String == "input"
        if isInput { self.failure = "发送结果未确认；不会自动重发" }
        self.record(isInput ? "input.unconfirmed" : "resize.unconfirmed")
        self.connected = false; self.sentSize = nil
        socket.cancel(with: .goingAway, reason: nil)
      }
    }
  }

  private func record(_ event: String, bytes: Int = 0, extra: [String: Any] = [:]) {
    if event == "output" || event == "consume" {
      let received = event == "output"
      outputLogCounters[received ? "receivedBytes" : "consumedBytes", default: 0] += bytes
      outputLogCounters[received ? "outputFrames" : "consumeFrames", default: 0] += 1
      if ProcessInfo.processInfo.systemUptime - outputLogAt >= 5 { flushOutputLog() }
      return
    }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var value: [String: Any] = [
      "at": formatter.string(from: Date()), "client": "native-ios", "event": event, "bytes": bytes,
      "connectionId": api.connectionID, "backendVersion": "unknown",
      "appVersion": Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown",
      "terminalSessionId": terminalID, "generation": generation, "uptime": ProcessInfo.processInfo.systemUptime,
      "queuedBytes": queuedBytes, "renderer": surface.renderer, "rendererVersion": "1.19.0",
      "committedOffset": committedCursor?.offset ?? -1, "streamId": committedCursor?.streamId ?? "",
    ]
    value.merge(AppBuildMetadata.fields.mapValues { $0 as Any }) { _, next in next }
    value.merge(extra) { _, next in next }
    if let entry = DiagnosticRecord.terminal(value) { DiagnosticStore.shared.append(scope: api.connectionID, entry) }
    events.append(value)
    if events.count > 2000 { events.removeFirst(events.count - 2000) }
  }

  private func flushOutputLog() {
    guard !outputLogCounters.isEmpty else { return }
    let counters = outputLogCounters; outputLogCounters.removeAll(keepingCapacity: true)
    outputLogAt = ProcessInfo.processInfo.systemUptime
    record("output.summary", extra: counters.mapValues { $0 as Any })
  }
}
