import SwiftUI

struct TerminalQuestionHandoffView: View {
  @ObservedObject var session: AppSession
  @ObservedObject var questions: TerminalQuestionsModel
  let target: TerminalQuestionHandoff
  let close: () -> Void
  @State private var retry = 0
  @State private var checking = true
  @State private var openingTerminal = false
  @State private var openTerminalError: String?

  private var activeComputer: Bool { session.connection?.scope == target.connectionScope }
  private var canRead: Bool { activeComputer && session.authenticated && session.health.status == .online }

  var body: some View {
    NavigationView {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if let computer = session.connection, activeComputer {
            Label(computer.name, systemImage: "desktopcomputer").font(.subheadline).foregroundStyle(.secondary)
          }
          if checking {
            ProgressView("正在核对原问题…")
          } else {
            if let error = questions.error {
              VStack(alignment: .leading, spacing: 8) {
                Text(error).foregroundStyle(.orange).accessibilityIdentifier("codex-question-handoff-error")
                Button("重新检查") { retry += 1 }
                  .buttonStyle(.bordered).accessibilityIdentifier("codex-question-handoff-retry")
              }
            }
            switch questions.notificationStatus {
            case .pending:
              if let requests = questions.response?.requests, !requests.isEmpty, let terminalID = questions.notificationTerminalID {
                Text("原任务的问题").font(.headline)
                ForEach(requests) { request in
                  TerminalQuestionForm(questions: questions, request: request, canEdit: canRead, canWrite: canRead && session.canWrite) {
                    guard canRead, session.canWrite, let api = session.api else { return }
                    Task { await questions.submit(api: api, terminalID: terminalID, request: request) }
                  }
                }
              } else {
                Text("当前没有待回答的结构化问题，请回原终端核对。")
                  .foregroundStyle(.secondary)
              }
            case .closed:
              Text(questions.notificationResolved ? "问题已处理" : "问题已结束")
                .font(.title2.bold()).accessibilityIdentifier("codex-question-handoff-state")
            case .unavailable, nil:
              if questions.notificationTerminalOnly {
                Text("等待你在原终端确认")
                  .font(.title2.bold()).accessibilityIdentifier("codex-question-handoff-state")
                Text("请打开原终端查看选项或完成确认。")
                  .foregroundStyle(.secondary)
              } else {
                Text("暂时无法核对").font(.title2.bold()).accessibilityIdentifier("codex-question-handoff-state")
                if questions.error == nil {
                  Button("重新检查") { retry += 1 }
                    .buttonStyle(.borderedProminent).accessibilityIdentifier("codex-question-handoff-retry")
                }
              }
            }
            if questions.notificationSubmissionNeedsCheck {
              Text("提交状态待核对，答案草稿已保留。").foregroundStyle(.secondary)
                .accessibilityIdentifier("codex-question-handoff-submit-unconfirmed")
            }
            if let openTerminalError {
              Text(openTerminalError).font(.caption).foregroundStyle(.red)
            }
            if let terminalID = questions.notificationTerminalID {
              let prominent = questions.notificationStatus == .closed
                || (questions.notificationStatus == .unavailable && questions.notificationTerminalOnly)
              let terminalButton = Button {
                guard canRead, !openingTerminal else { return }
                openingTerminal = true
                openTerminalError = nil
                Task {
                  defer { openingTerminal = false }
                  await openTerminal(terminalID, panelID: questions.notificationPanelID, focusPanel: true)
                  if activeComputer, session.terminal?.id == terminalID {
                    close()
                  } else {
                    openTerminalError = "暂时无法打开原终端，请稍后重试或关闭后手动进入。"
                  }
                }
              } label: {
                if openingTerminal {
                  HStack(spacing: 8) {
                    ProgressView()
                    Text("正在打开原终端…")
                  }
                } else {
                  Text("回原终端查看")
                }
              }
              .disabled(!canRead || openingTerminal)
              .accessibilityIdentifier("codex-question-handoff-terminal")
              if prominent {
                terminalButton.buttonStyle(.borderedProminent)
              } else {
                terminalButton.buttonStyle(.bordered)
              }
            }
          }
        }.frame(maxWidth: .infinity, alignment: .leading).padding()
      }
      .navigationTitle(questions.notificationTitle ?? (questions.notificationTerminalOnly ? "终端待确认" : "Codex 回复辅助"))
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .navigationBarLeading) { Button("关闭", action: close) }
      }
    }
    .navigationViewStyle(.stack)
    .task(id: retry) { await check() }
    .onChange(of: session.generation) { _ in questions.invalidateNotificationTransport(target) }
    .onDisappear { questions.closeNotification(target) }
  }

  private func check() async {
    checking = true
    if retry == 0 {
      questions.openNotification(target)
      // The notification may have selected a different saved computer.
      let deadline = Date().addingTimeInterval(8)
      while (!activeComputer || !session.foreground || session.checking || session.replacingTransport || session.health.status == .checking) && Date() < deadline {
        do { try await Task.sleep(nanoseconds: 150_000_000) } catch { return }
      }
    } else if activeComputer && !canRead {
      await session.reconnectRoutes()
    }
    guard !Task.isCancelled else { return }
    guard canRead, let api = session.api else {
      questions.notificationUnavailable(target)
      checking = false
      return
    }
    await questions.refreshNotification(api: api, target: target)
    guard !Task.isCancelled else { return }
    let directOpen =
      (questions.notificationStatus == .unavailable && questions.notificationTerminalOnly)
      || (questions.notificationStatus == .closed && !questions.hasNotificationOperation(target))
    if directOpen, let terminalID = questions.notificationTerminalID {
      await openTerminal(terminalID, panelID: questions.notificationPanelID, focusPanel: true)
      guard !Task.isCancelled else { return }
      if activeComputer, session.terminal?.id == terminalID {
        close()
        return
      }
    }
    checking = false
    if questions.notificationStatus == .pending, let terminalID = questions.notificationTerminalID {
      await openTerminal(terminalID, panelID: questions.notificationPanelID, focusPanel: false)
    }
    while !Task.isCancelled && questions.notificationStatus == .pending {
      do { try await Task.sleep(nanoseconds: 1_000_000_000) } catch { return }
      guard canRead, session.api === api else {
        questions.notificationUnavailable(target)
        return
      }
      if session.foreground { await questions.refreshNotification(api: api, target: target) }
    }
  }

  private func openTerminal(_ id: String, panelID: String?, focusPanel: Bool) async {
    guard canRead else { return }
    await session.openNotificationTerminal(id, panelID: panelID, focusPanel: focusPanel)
  }
}
