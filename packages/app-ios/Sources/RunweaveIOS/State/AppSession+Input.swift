import IOSDiagnostics
import Foundation

extension AppSession {
  func recordUserAction(_ action: String, terminalID: String) {
    guard terminal?.id == terminalID else { return }
    terminalController?.recordUserAction(action)
  }

  func isCommandActive(_ id: String) -> Bool {
    overview?.sessions.first { $0.id == id }?.terminalState.state == "agent_running"
  }

  func stopCommand(_ id: String) async throws {
    guard canWrite, terminal?.id == id else { throw APIError.offline }
    try await withConnection { try await $0.interrupt(id: id) }
    // The authoritative terminal-state event decides whether the Agent stopped.
  }

  func appendDraft(_ text: String, terminalID: String) {
    guard !text.isEmpty else { return }
    let previous = terminalDrafts[terminalID] ?? ""
    setDraft(
      previous
        + (previous.isEmpty || previous.hasSuffix(" ") || previous.hasSuffix("\n") ? "" : " ")
        + text,
      terminalID: terminalID)
  }

  /// Sends a fixed reply without consuming or changing the composer's text and attachments.
  func sendInstantReply(_ text: String, terminalID: String, controller: SessionController, mode: String = "line") async throws {
    guard canWrite, terminal?.id == terminalID, terminalController === controller else {
      throw APIError.offline
    }
    let epoch = generation
    do {
      try await controller.sendCommand(text, mode: mode, recordQuickInput: false)
      guard generation == epoch, terminalController === controller, !Task.isCancelled else {
        throw CancellationError()
      }
    } catch {
      if generation == epoch, !(error is CancellationError) {
        await handle(error, epoch: epoch, reportFailure: false)
      }
      throw error
    }
  }

  private static func executableBasename(_ command: String?) -> String? {
    guard let tokens = command?.split(whereSeparator: { $0.isWhitespace }), !tokens.isEmpty else {
      return nil
    }
    var index = 0
    if tokens[index] == "env" {
      index += 1
      while index < tokens.count, tokens[index].hasPrefix("-") {
        index += tokens[index] == "-u" ? 2 : 1
      }
    }
    while index < tokens.count {
      let token = tokens[index]
      if let eq = token.firstIndex(of: "="), eq > token.startIndex,
        token[..<eq].allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" })
      {
        index += 1
      } else {
        break
      }
    }
    guard index < tokens.count else { return nil }
    let cleaned = String(tokens[index]).trimmingCharacters(in: CharacterSet(charactersIn: "'\""))
      .replacingOccurrences(of: "\\", with: "/")
    return cleaned.split(separator: "/").last.map(String.init)?.lowercased()
  }

  func composerQueueKey(terminalID: String) -> TerminalPromptSubmitKey? {
    guard terminal?.id == terminalID, let controller = terminalController else { return nil }
    let current = overview?.sessions.first { $0.id == terminalID }
    // Overview receives command-change events even when the open socket's metadata is unchanged.
    let command: String?
    if let current { command = current.activeCommand }
    else if let metadata = controller.metadata { command = metadata.activeCommand }
    else { command = terminal?.activeCommand }
    let state = current?.terminalState
    let stateAgent = state.flatMap {
      ["agent_starting", "agent_idle", "agent_running"].contains($0.state) ? $0.agent : nil
    }
    let agent = Self.executableBasename(command) ?? (command == nil ? stateAgent : nil)
    switch agent {
    case "codex", "trae", "traex", "traecli": return .tab
    case "pi": return .altEnter
    case "agy": return .altM
    default: return nil
    }
  }

  @discardableResult
  func sendCommand(terminalID: String, queue: Bool = false) async throws -> ClientDiagnosticOperation? {
    let action = ClientDiagnosticOperation(.terminalSend, observer: api.flatMap { QualityDiagnosticsUploader.shared.observer(api: $0, terminalID: terminalID) })
    var reachedTransport = false
    defer { if !reachedTransport { action.stage(.rejected) } }
    guard canWrite, terminal?.id == terminalID, let controller = terminalController else {
      throw APIError.offline
    }
    let submitKey = queue ? composerQueueKey(terminalID: terminalID) : nil
    guard !queue || submitKey != nil else { throw AttachmentError("当前终端不支持原生排队") }
    let draft = terminalDrafts[terminalID] ?? ""
    let draftRevision = draftRevisions[terminalID]
    let recordQuickInput: Bool? = suppressedQuickInputDrafts.contains(terminalID) ? false : nil
    let text = queue ? draft : draft.replacingOccurrences(of: "\\s+$", with: "", options: .regularExpression)
    let attachments = attachmentDrafts.attachments[terminalID] ?? []
    guard attachments.allSatisfy({ $0.path != nil }) else {
      throw AttachmentError("请等待附件上传完成，或重试、移除上传失败的附件")
    }
    let paths = attachments.compactMap(\.path).map {
      "'" + $0.replacingOccurrences(of: "'", with: "'\"'\"'") + "'"
    }
    let payload = ([text].filter { !$0.isEmpty } + paths).joined(separator: " ")
    guard !payload.isEmpty else { return nil }
    setDraftSendUnconfirmed(true, terminalID: terminalID)
    let analyticsAction: MobileAnalytics.Action = queue ? .composerQueue : .composerSend
    MobileAnalytics.actionEvent(analyticsAction, .started)
    let epoch = generation
    let agent = overview?.sessions.first { $0.id == terminalID }?.terminalState.agent
    let isSlash = text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
    let mode = queue ? "prompt_replace" : (agent == "codex" && isSlash ? "codex_slash_command" : "line")
    do {
      reachedTransport = true
      try await controller.sendCommand(payload, mode: mode, recordQuickInput: recordQuickInput,
        submitKey: submitKey, diagnostics: action)
      guard generation == epoch, terminalController === controller, !Task.isCancelled else {
        throw CancellationError()
      }
      if draftRevisions[terminalID] == draftRevision { setDraft("", terminalID: terminalID) }
      attachmentDrafts.remove(Set(attachments.map(\.id)), terminalID: terminalID)
      setDraftSendUnconfirmed(false, terminalID: terminalID)
      MobileAnalytics.actionEvent(analyticsAction, .acknowledged)
      action.stage(.stateUpdated)
    } catch {
      if generation == epoch, !isInputResultUncertain(error) {
        setDraftSendUnconfirmed(false, terminalID: terminalID)
      }
      MobileAnalytics.actionEvent(analyticsAction, error is CancellationError ? .interrupted : .unconfirmed)
      if generation == epoch, !(error is CancellationError) { await handle(error, epoch: epoch) }
      throw error
    }
    return action
  }
}
