import Combine
import SwiftUI

struct TerminalSubtaskScreenSnapshot: Equatable {
  let liveChildCount: Int
  let activeChildCount: Int
  let badgeTone: SubtaskBadgeTone
  let receipts: [TerminalSubtaskReceiptItem]
  let currentChildTask: TerminalTask?
}

@MainActor
func terminalSubtaskState(session: AppSession, terminalID: String) -> StateProjection<TerminalSubtaskScreenSnapshot> {
  StateProjection(changes: Publishers.Merge(session.subtasks.changes, session.home.changes).eraseToAnyPublisher()) {
    readSubtaskSnapshot(session: session, terminalID: terminalID)
  }
}

@MainActor
private func readSubtaskSnapshot(
  session: AppSession,
  terminalID: String
) -> TerminalSubtaskScreenSnapshot {
  let parentTasks = session.subtasks.tasks(forParent: terminalID)
  let liveChildren: [(TerminalTask, HomeTerminal)] = parentTasks.compactMap { task in
    guard let childID = task.terminalSessionId, let terminal = session.home.terminal(childID)
    else { return nil }
    return (task, terminal)
  }
  let receipts = session.subtasks.receiptItems(forParent: terminalID)
  let activeCount = liveChildren.filter { $0.0.isRunning(terminal: $0.1) }.count
  let hasFailure = liveChildren.contains { session.subtasks.hasUndismissedFailedReceipt(for: $0.0) }
    || receipts.contains(where: \.isFailed)
  let hasNeedsDecision = liveChildren.contains {
    $0.0.latestDispatch?.sourceDelivery?.receipt?.needsDecision == true
  }
  let hasManual = receipts.contains(where: \.isManualOnly)
  let hasPending = receipts.contains(where: \.isPending)
  let tone: SubtaskBadgeTone
  if hasFailure {
    tone = .failure
  } else if hasNeedsDecision || hasManual {
    tone = .warning
  } else if hasPending {
    tone = .pending
  } else if activeCount > 0 {
    tone = .active
  } else {
    tone = .idle
  }
  return TerminalSubtaskScreenSnapshot(
    liveChildCount: liveChildren.count,
    activeChildCount: activeCount,
    badgeTone: tone,
    receipts: receipts,
    currentChildTask: session.subtasks.task(forChildSession: terminalID)
  )
}

extension TerminalScreen {
  var subtaskOverlayCovered: Bool {
    showingSubtaskList || activeReceiptTarget != nil || showingSubtaskLaunch || closingParentTarget != nil
  }

  func activateSubtaskState() {
    subtaskState.setActive(true)
    if !session.subtasks.hasLoaded {
      session.subtasks.scheduleRefresh(session: session, immediate: true)
    }
  }

  func subtaskSheets(projectID: String, onDismiss: @escaping () -> Void) -> some View {
    TerminalSubtaskSheetsHost(
      session: session,
      controller: controller,
      terminalID: details.id,
      projectID: projectID,
      cwd: cwd,
      showingList: $showingSubtaskList,
      activeReceiptTarget: $activeReceiptTarget,
      showingLaunch: $showingSubtaskLaunch,
      closingParentTarget: $closingParentTarget,
      onDismissStandard: onDismiss,
      onDismissLaunch: {
        subtaskViewportCovered = false
        onDismiss()
      }
    )
  }

  func openSubtaskLaunch() {
    controller.surface.view.window?.endEditing(true)
    // Reserve PTY size before the form sheet and software keyboard animate in.
    subtaskViewportCovered = true
    showingSubtaskLaunch = true
  }

  func requestDeleteCurrentTerminal() {
    Task { @MainActor in
      let children = await session.prepareCloseChildren(forParent: details.id)
      if children.isEmpty {
        deleting = true
      } else {
        controller.surface.view.window?.endEditing(true)
        closingParentTarget = PendingTerminalCloseTarget(
          terminalSessionId: details.id,
          title: title,
          children: children,
          changeNotice: nil
        )
      }
    }
  }

  func confirmTerminalDeletion() {
    Task { @MainActor in
      do {
        let outcome = try await session.closeTerminalWithSubtasks(
          id: details.id,
          action: "unbind",
          expectedChildren: []
        )
        if case .childrenChanged(let latestChildren) = outcome {
          controller.surface.view.window?.endEditing(true)
          closingParentTarget = PendingTerminalCloseTarget(
            terminalSessionId: details.id,
            title: title,
            children: latestChildren,
            changeNotice: "检测到父终端名下新增了子任务，请核对最新清单后再选择处置方式。"
          )
        }
      } catch {
        if !(error is CancellationError) {
          session.error = displayError(error)
        }
      }
    }
  }
}

private struct TerminalSubtaskSheetsHost: View {
  @ObservedObject var session: AppSession
  let controller: SessionController
  let terminalID: String
  let projectID: String
  let cwd: String
  @Binding var showingList: Bool
  @Binding var activeReceiptTarget: SubtaskReceiptSheetTarget?
  @Binding var showingLaunch: Bool
  @Binding var closingParentTarget: PendingTerminalCloseTarget?
  let onDismissStandard: () -> Void
  let onDismissLaunch: () -> Void

  var body: some View {
    Color.clear
      .sheet(isPresented: $showingList, onDismiss: onDismissStandard) {
        TerminalSubtaskListSheet(session: session, parentTerminalID: terminalID) { target in
          controller.surface.view.window?.endEditing(true)
          activeReceiptTarget = target
        }
      }
      .background {
        Color.clear.sheet(item: $activeReceiptTarget, onDismiss: onDismissStandard) { target in
          TerminalSubtaskReceiptSheet(session: session, target: target)
        }
      }
      .background {
        Color.clear.sheet(isPresented: $showingLaunch, onDismiss: onDismissLaunch) {
          TerminalSubtaskLaunchSheet(
            session: session,
            parentTerminalID: terminalID,
            projectID: projectID,
            cwd: cwd
          )
        }
      }
      .background {
        Color.clear.sheet(item: $closingParentTarget, onDismiss: onDismissStandard) { target in
          TerminalSubtaskCloseSheet(session: session, target: target)
        }
      }
  }
}
