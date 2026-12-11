import SwiftUI

/// Only menu inputs invalidate the native menu, never output counters or unrelated sessions.
struct TerminalActionsMenu: View, Equatable {
  @State private var showingPrWatch = false
  let session: AppSession
  @State var handoff = false
  let controller: SessionController
  let terminalID: String
  let cwd: String
  let canReturnToBottom: Bool
  let canReconnect: Bool
  let canDelete: Bool
  let canShare: Bool
  let sharing: Bool
  let share: () -> Void
  let canReview: Bool
  let reviewAgain: Bool
  let reviewProfiles: [AgentProfile]
  let review: (String?) -> Void
  let canPlanReview: Bool
  let planReviewAgain: Bool
  let openPlanReview: () -> Void
  let hasReview: Bool
  let openReviewReport: () -> Void
  let canReply: Bool
  let reply: () -> Void
  let openDesktop: () -> Void
  let supervisionEnabled: Bool
  let isDone: Bool
  let canFork: Bool
  let subtaskLaunchDisabledReason: String?
  let openSubtaskLaunch: () -> Void
  let requestDelete: () -> Void
  @Binding var showingBranchUpdates: Bool
  @Binding var showingSupervision: Bool
  @Binding var showingHistory: Bool
  @Binding var showingInfo: Bool
  @Binding var showingDiagnostics: Bool

  static func == (lhs: Self, rhs: Self) -> Bool {
    // Bindings target the same TerminalScreen state for this controller and terminal identity.
    lhs.session === rhs.session && lhs.controller === rhs.controller
      && lhs.terminalID == rhs.terminalID && lhs.cwd == rhs.cwd
      && lhs.canReturnToBottom == rhs.canReturnToBottom
      && lhs.canReconnect == rhs.canReconnect && lhs.canDelete == rhs.canDelete
      && lhs.canShare == rhs.canShare && lhs.sharing == rhs.sharing
      && lhs.supervisionEnabled == rhs.supervisionEnabled
      && lhs.isDone == rhs.isDone
      && lhs.canReview == rhs.canReview
      && lhs.reviewAgain == rhs.reviewAgain
      && lhs.reviewProfiles == rhs.reviewProfiles
      && lhs.canPlanReview == rhs.canPlanReview
      && lhs.planReviewAgain == rhs.planReviewAgain
      && lhs.hasReview == rhs.hasReview
      && lhs.canFork == rhs.canFork && lhs.canReply == rhs.canReply
      && lhs.subtaskLaunchDisabledReason == rhs.subtaskLaunchDisabledReason
  }

  var body: some View {
    Menu {
      Section("任务与协作") {
        Button {
          Task {
            do { try await session.updateTerminal(terminalID, change: .done(!isDone)) }
            catch { if !(error is CancellationError) { session.error = displayError(error) } }
          }
        } label: {
          Label(isDone ? "取消已完成" : "标记已完成", systemImage: isDone ? "arrow.uturn.backward.circle" : "checkmark.circle")
        }
        .disabled(!session.canEditTerminal(terminalID))
        .accessibilityIdentifier("terminal-menu-toggle-done")
        if canReply {
          Button(action: reply) { Label("回复辅助", systemImage: "questionmark.bubble") }
            .accessibilityIdentifier("codex-reply-assistant-open")
        }
        Button(action: openSubtaskLaunch) {
          if let reason = subtaskLaunchDisabledReason {
            Label("派发子任务…", systemImage: "arrow.branch")
            Text(reason)
          } else {
            Label("派发子任务…", systemImage: "arrow.branch")
          }
        }
        .disabled(subtaskLaunchDisabledReason != nil)
        .accessibilityHint(subtaskLaunchDisabledReason ?? "")
        .accessibilityIdentifier("terminal-menu-dispatch-subtask")
        Button { handoff = true } label: { Label("换 Agent / 交接…", systemImage: "arrow.left.arrow.right") }
          .disabled(!session.canEditTerminal(terminalID))
          .accessibilityIdentifier("terminal-menu-handoff")
        Button {
          Task {
            do { try await session.forkTerminal(terminalID) }
            catch { if !(error is CancellationError) { session.error = displayError(error) } }
          }
        } label: { Label("分支对话 (Fork)", systemImage: "tuningfork") }
          .disabled(!canFork).accessibilityIdentifier("terminal-menu-fork-codex")
      }

      Section("审查与监控") {
        if reviewProfiles.isEmpty {
          Button { review(nil) } label: { Label(reviewAgain ? "重新代码 Review" : "代码 Review", systemImage: "checkmark.bubble") }
            .disabled(!canReview).accessibilityIdentifier("terminal-menu-code-review")
        } else {
          Menu {
            Button { review(nil) } label: {
              if let defaultProfile = reviewProfiles.first(where: \.isDefaultCodeReview) {
                Text("使用默认预设（\(defaultProfile.label)）")
              } else {
                Text("使用系统默认（Codex）")
              }
            }
            Divider()
            ForEach(reviewProfiles) { profile in
              Button { review(profile.id) } label: {
                if let notes = profile.notes, !notes.isEmpty {
                  Text("\(profile.summaryLabel) — \(notes)")
                } else {
                  Text(profile.summaryLabel)
                }
              }.disabled(!profile.isAvailable)
            }
          } label: {
            Label(reviewAgain ? "重新代码 Review" : "代码 Review", systemImage: "checkmark.bubble")
          }.disabled(!canReview).accessibilityIdentifier("terminal-menu-code-review")
        }
        Button(action: openPlanReview) {
          Label(planReviewAgain ? "重新计划 Review" : "计划 Review", systemImage: "doc.text.magnifyingglass")
        }
        .disabled(!canPlanReview)
        .accessibilityIdentifier("terminal-menu-plan-review")
        if hasReview {
          Button(action: openReviewReport) { Label("审查报告", systemImage: "doc.plaintext") }
            .accessibilityIdentifier("terminal-menu-code-review-report")
        }
        Button { showingPrWatch = true } label: { Label("PR 值守", systemImage: "point.3.connected.trianglepath.dotted") }
        Button { showingSupervision = true } label: {
          Label(supervisionEnabled ? "长任务监控 · 已开启" : "长任务监控", systemImage: "eye")
        }.accessibilityIdentifier("terminal-menu-task-supervision")
        Button { showingBranchUpdates = true } label: {
          Label("主分支更新", systemImage: "arrow.triangle.pull")
        }.accessibilityIdentifier("terminal-menu-branch-updates")
      }

      Section("查看与分享") {
        Button(action: openDesktop) { Label("打开 Mac 桌面", systemImage: "display") }
          .accessibilityIdentifier("terminal-remote-desktop-open")
        Button { showingHistory = true } label: { Label("终端历史", systemImage: "clock.arrow.circlepath") }
        Button(action: share) {
          Label(sharing ? "正在创建快照…" : "分享终端快照", systemImage: "square.and.arrow.up")
        }.disabled(!canShare || sharing)
          .accessibilityIdentifier("terminal-share-snapshot")
        Button { showingInfo = true } label: {
          Label("终端信息", systemImage: "info.circle")
        }
      }

      Section("连接与控制") {
        Button { controller.returnToBottom() } label: { Label("回到底部", systemImage: "arrow.down.to.line") }
          .disabled(!canReturnToBottom)
        Button { Task { await session.reconnectTerminal() } } label: { Label("重连", systemImage: "arrow.clockwise") }
          .disabled(!canReconnect)
        Button { showingDiagnostics = true } label: { Label("诊断", systemImage: "stethoscope") }
      }

      Section {
        Button(role: .destructive, action: requestDelete) {
          Label("删除终端", systemImage: "trash")
        }.disabled(!canDelete)
      }
    } label: {
      Image(systemName: "ellipsis")
    }.accessibilityLabel("终端操作")
    .sheet(isPresented: $handoff) { ContextHandoffSheet(session: session, terminalID: terminalID) }
      .sheet(isPresented: $showingPrWatch) { PrWatchSheet(session: session, terminalID: terminalID) }
      .fullScreenCover(isPresented: $showingBranchUpdates) {
        BranchUpdatesView(session: session, terminalID: terminalID, cwd: cwd,
          title: session.overview?.sessions.first(where: { $0.id == terminalID })?.title ?? "当前终端")
      }
  }
}
