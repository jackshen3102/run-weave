import SwiftUI

struct TerminalSourceBanner: View {
  @ObservedObject var session: AppSession
  let source: TerminalSessionSource
  let sourceIsParent: Bool
  let scheduledSourceName: String?
  var childTask: TerminalTask? = nil
  let dismiss: DismissAction

  private func originLabel(origin: TerminalOriginSource, parentTitle: String?) -> String {
    if origin.isTask || childTask != nil {
      let role = childTask?.isHumanControlled == true ? "子任务（人工接管）" : "子任务（托管中）"
      if let parentTitle {
        return "\(role) · 返回父终端：\(parentTitle)"
      }
      return "\(role) · 返回父终端"
    }
    if let parentTitle { return "来源：\(parentTitle)" }
    return "来源：原终端"
  }

  var body: some View {
    switch source {
    case .scheduledTask(let scheduled):
      Button {
        // Pop the nested destination before disposing its terminal controller.
        // Home owns an in-place destination replacement and must not pop.
        if sourceIsParent { dismiss() }
        session.openScheduledSource(scheduled)
      } label: {
        Label("来源：\(scheduledSourceName ?? "定时任务")", systemImage: "calendar.badge.clock")
          .font(.caption).lineLimit(1)
      }.padding(.vertical, 5).accessibilityIdentifier("scheduled-task-source")
    case .terminal(let origin):
      let isSubtask = origin.isTask || childTask != nil
      if let originTerminal = session.home.terminal(origin.terminalSessionId) {
        Button {
          Task { await session.openTerminal(origin.terminalSessionId) }
        } label: {
          Label(
            originLabel(origin: origin, parentTitle: originTerminal.title),
            systemImage: isSubtask ? "arrow.uturn.backward.circle.fill" : "arrow.uturn.backward.circle"
          )
          .font(.caption)
          .foregroundColor(isSubtask && childTask?.isHumanControlled == true ? .orange : nil)
          .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .accessibilityIdentifier(isSubtask ? "terminal-subtask-source-banner" : "terminal-source")
      } else if session.overview != nil {
        Label(
          isSubtask
            ? "\(childTask?.isHumanControlled == true ? "子任务（人工接管）" : "子任务（托管中）") · 父终端已关闭"
            : "来源：原终端已关闭",
          systemImage: "arrow.uturn.backward.circle"
        )
        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
        .padding(.horizontal, 12)
        .padding(.vertical, 5).accessibilityIdentifier("terminal-source-closed")
      } else {
        Button {
          Task { await session.openTerminal(origin.terminalSessionId) }
        } label: {
          Label(
            originLabel(origin: origin, parentTitle: nil),
            systemImage: isSubtask ? "arrow.uturn.backward.circle.fill" : "arrow.uturn.backward.circle"
          )
          .font(.caption).lineLimit(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 5)
        .accessibilityIdentifier(isSubtask ? "terminal-subtask-source-banner" : "terminal-source")
      }
    case .unknown:
      EmptyView()
    }
  }
}
