import RunweaveBrowser
import SwiftUI

extension TerminalScreen {
  @ToolbarContentBuilder var terminalToolbar: some ToolbarContent {
    ToolbarItem(placement: .principal) {
      TerminalTitleView(title: title, projectName: projectName,
        connectionName: session.connection?.name ?? "电脑", status: status,
        programStatus: currentTerminal?.programStatus?.label)
    }
    ToolbarItemGroup(placement: .navigationBarTrailing) {
      if subtaskState.value.liveChildCount > 0 || !subtaskState.value.receipts.isEmpty {
        Button {
          controller.surface.view.window?.endEditing(true)
          showingSubtaskList = true
        } label: {
          Text(
            subtaskState.value.liveChildCount > 0
              ? "子 \(subtaskState.value.liveChildCount)"
              : "子回执"
          )
          .font(.caption2.weight(.semibold))
          .padding(.horizontal, 7)
          .padding(.vertical, 4)
          .background(subtaskState.value.badgeTone.color.opacity(0.18))
          .foregroundColor(subtaskState.value.badgeTone.color)
          .cornerRadius(7)
        }
        .accessibilityLabel(
          subtaskState.value.liveChildCount > 0
            ? "查看 \(subtaskState.value.liveChildCount) 个子任务"
            : "查看子任务回执"
        )
        .accessibilityIdentifier("terminal-subtask-list-open")
      }
      if let title = browser.pageTitle {
        Button {
          guard let source = session.activeBrowserSource,
            browserPresentation.activeHostID == browserPresentationID,
            browser.hostPresentationAvailable(source: source, registrationID: browserPresentationID) else { return }
          browser.resume()
        } label: { Image(systemName: "globe") }
        .accessibilityLabel("恢复网页：\(title)")
        .accessibilityIdentifier("terminal-browser-resume")
        .disabled(browser.clearing)
      }
      if (presentation.value.completionRevision ?? 0) > (presentation.value.acknowledgedRevision ?? 0) {
        Button {
          Task { await session.acknowledgeTerminal(details.id) }
        } label: {
          HStack(spacing: 3) {
            TerminalAttentionBadge(unread: true, bell: false, showLabel: false)
            Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundColor(.green)
          }
          .padding(.horizontal, 7).padding(.vertical, 5)
          .background(Color.green.opacity(0.14), in: Capsule())
        }
        .accessibilityLabel("有新的接管提醒，标记已读")
        .disabled(!session.canWrite || presentation.value.acknowledging)
      }
      TerminalActionsMenu(
        session: session, controller: controller, terminalID: details.id,
        cwd: cwd, canReturnToBottom: session.canWrite && controller.canSend,
        canReconnect: session.canReconnect, canDelete: session.canWrite,
        canShare: session.canWrite, sharing: sharing, share: shareSnapshot,
        canReview: codeReview.canStartCode, reviewAgain: codeReview.codeReviewAgain,
        reviewProfiles: codeReview.profiles, review: { codeReview.startCode(profileID: $0) },
        canPlanReview: codeReview.canStartPlan, planReviewAgain: codeReview.planReviewAgain,
        openPlanReview: {
          controller.surface.view.window?.endEditing(true)
          codeReview.showingPlanLaunch = true
        },
        hasReview: codeReview.latest != nil, openReviewReport: { codeReview.openReport() },
        canReply: currentTerminal?.terminalState.agent == "codex", reply: openReplyAssistant,
        openDesktop: { remoteDesktop.requestOpen(backendConnectionID: session.connection?.id) },
        supervisionEnabled: supervision.watch?.enabled == true,
        isDone: presentation.value.doneAt != nil,
        canFork: session.canWrite && session.agentProviders.canFork(currentTerminal?.terminalState.agent)
          && currentTerminal?.terminalState.state == "agent_idle",
        subtaskLaunchDisabledReason: session.subtasks.launchDisabledReason(
          terminalID: details.id,
          details: details,
          homeTerminal: currentTerminal,
          canWrite: session.canWrite
        ),
        openSubtaskLaunch: openSubtaskLaunch,
        requestDelete: requestDeleteCurrentTerminal,
        showingBranchUpdates: $showingBranchUpdates, showingSupervision: $showingSupervision,
        showingHistory: $showingHistory,
        showingInfo: $showingInfo, showingDiagnostics: $showingDiagnostics
      ).equatable()
    }
  }

  func connectBrowserIntents() {
    guard let source = session.browserSource, session.terminal?.id == details.id,
      session.terminalController === controller else { return }
    let composer = $showingComposer
    let history = $showingHistory
    let conversation = $showingConversation
    let info = $showingInfo
    let reply = $replyContext
    let diagnostics = $showingDiagnostics
    let deletion = $deleting
    let subtaskList = $showingSubtaskList
    let subtaskReceipt = $activeReceiptTarget
    let subtaskLaunch = $showingSubtaskLaunch
    let subtaskClose = $closingParentTarget
    let share = $snapshotShare
    let sharePending = $sharing
    let browser = browser
    let registrationID = browserPresentationID
    // Bindings read current SwiftUI storage; capturing this View's Bool values would go stale.
    let entry = BrowserPresentationCoordinator.Entry(
      id: registrationID,
      hostID: ObjectIdentifier(controller),
      returnLabel: "回终端"
    ) { [weak session, weak controller, weak browser, weak sessionMetrics] in
      guard let session, let controller, let browser, session.activeBrowserSource == source,
        session.terminalController === controller, let window = controller.surface.view.window else { return false }
      let systemBusy = window.rootViewController?.presentedViewController != nil
      return !composer.wrappedValue && !history.wrappedValue && !conversation.wrappedValue && !info.wrappedValue
        && sessionMetrics?.isPresentingSheet != true
        && !diagnostics.wrappedValue && !deletion.wrappedValue
        && !subtaskList.wrappedValue && subtaskReceipt.wrappedValue == nil
        && !subtaskLaunch.wrappedValue && subtaskClose.wrappedValue == nil
        && reply.wrappedValue == nil && !systemBusy
        && share.wrappedValue == nil && !sharePending.wrappedValue
        && browser.state != .presented && !browser.hasPrompt
    }
    browserPresentation.activate(entry, browser: browser, source: source)
    controller.openLinkRequested = { [weak session, weak browser] intent in
      guard let session, let browser, let activeSource = session.activeBrowserSource else { return }
      browser.open(intent, source: activeSource, presentationAvailable:
        browser.hostPresentationAvailable(source: activeSource, registrationID: registrationID))
    }
  }
}
