import Clarity
import SwiftUI

struct PendingTerminalCloseTarget: Identifiable, Equatable {
  let terminalSessionId: String
  let title: String
  var children: [CloseTerminalSessionChildSummary]
  var changeNotice: String?

  var id: String { terminalSessionId }
}

struct TerminalSubtaskCloseSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  let target: PendingTerminalCloseTarget

  @State private var children: [CloseTerminalSessionChildSummary]
  @State private var changeNotice: String?
  @State private var submittingAction: String?
  @State private var failure: String?

  init(session: AppSession, target: PendingTerminalCloseTarget) {
    self.session = session
    self.target = target
    _children = State(initialValue: target.children)
    _changeNotice = State(initialValue: target.changeNotice)
  }

  private var busy: Bool { submittingAction != nil }
  private var humanChildren: [CloseTerminalSessionChildSummary] {
    children.filter(\.isHumanControlled)
  }

  private func childTitle(_ child: CloseTerminalSessionChildSummary) -> String {
    session.home.terminal(child.terminalSessionId)?.title ?? child.goal
  }

  private func phaseLabel(_ phase: String) -> String {
    switch phase {
    case "creating": return "创建中"
    case "created": return "已创建"
    case "starting": return "启动中"
    case "ready": return "运行中"
    case "unavailable": return "不可用"
    default: return phase
    }
  }

  private func submit(action: String) {
    guard !busy else { return }
    submittingAction = action
    failure = nil
    let expected = children.map(\.expectedSnapshot)
    Task { @MainActor in
      defer { submittingAction = nil }
      do {
        let outcome = try await session.closeTerminalWithSubtasks(
          id: target.terminalSessionId,
          action: action,
          expectedChildren: expected
        )
        switch outcome {
        case .closed, .alreadyDeleted:
          dismiss()
        case .childrenChanged(let latest):
          children = latest
          changeNotice = "父终端名下子任务列表或人工接管状态已变化，请核对最新列表后重新确认。"
        }
      } catch {
        if !(error is CancellationError) {
          failure = displayError(error)
        }
      }
    }
  }

  var body: some View {
    NavigationView {
      List {
        Section {
          VStack(alignment: .leading, spacing: 6) {
            Text(target.title)
              .font(.headline)
            Text("关闭后将结束该父终端会话及其活跃旁聊（旁聊记录保留）。请选择名下同工作区子终端的处置方式。")
              .font(.caption)
              .foregroundColor(.secondary)
          }
          .padding(.vertical, 2)
        }

        if let changeNotice {
          Section {
            HStack(alignment: .top, spacing: 8) {
              Image(systemName: "exclamationmark.triangle.fill")
                .foregroundColor(.orange)
              Text(changeNotice)
                .font(.caption)
                .foregroundColor(.orange)
            }
            .accessibilityIdentifier("subtask-close-changed-banner")
          }
        }

        if !humanChildren.isEmpty {
          Section {
            HStack(alignment: .top, spacing: 8) {
              Image(systemName: "hand.raised.fill")
                .foregroundColor(.red)
              VStack(alignment: .leading, spacing: 4) {
                Text("含 \(humanChildren.count) 个已被人工接管的子终端")
                  .font(.subheadline.weight(.semibold))
                  .foregroundColor(.red)
                Text("人工接管中的子终端可能包含未提交操作；如需保留继续处理，请选择「解绑保留子终端」。")
                  .font(.caption)
                  .foregroundColor(.secondary)
              }
            }
            .accessibilityIdentifier("subtask-close-human-warning")
          }
        }

        Section("存活子终端（\(children.count)）") {
          if children.isEmpty {
            Text("当前已无存活子终端，可直接关闭父终端。")
              .font(.caption)
              .foregroundColor(.secondary)
          } else {
            ForEach(children) { child in
              VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                  Text(childTitle(child))
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  Text(child.isHumanControlled ? "人工接管" : "托管中")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background((child.isHumanControlled ? Color.orange : Color.blue).opacity(0.16))
                    .foregroundColor(child.isHumanControlled ? .orange : .blue)
                    .cornerRadius(5)
                }
                if child.goal != childTitle(child) {
                  Text(child.goal)
                    .font(.caption)
                    .foregroundColor(.secondary)
                    .lineLimit(2)
                }
                Text("阶段：\(phaseLabel(child.phase)) · \(child.taskId)")
                  .font(.caption2)
                  .foregroundColor(.secondary)
                  .lineLimit(1)
              }
              .padding(.vertical, 2)
              .accessibilityIdentifier("subtask-close-child-\(child.terminalSessionId)")
            }
          }
        }

        if let failure {
          Section {
            Text(failure)
              .font(.caption)
              .foregroundColor(.red)
          }
        }

        Section {
          if !children.isEmpty {
            Button {
              submit(action: "unbind")
            } label: {
              VStack(alignment: .leading, spacing: 3) {
                HStack {
                  Text(submittingAction == "unbind" ? "正在解绑并关闭父终端…" : "解绑保留子终端（仅关父终端）")
                    .fontWeight(.semibold)
                  Spacer()
                  if submittingAction == "unbind" { ProgressView() }
                }
                Text("子终端转为独立顶级终端并切为人工控制，停止闲置自动回收。")
                  .font(.caption2)
                  .foregroundColor(.secondary)
              }
              .padding(.vertical, 2)
            }
            .disabled(busy || !session.canWrite)
            .accessibilityIdentifier("subtask-close-unbind")
          }

          Button(role: .destructive) {
            submit(action: "close")
          } label: {
            HStack {
              Text(
                submittingAction == "close"
                  ? "正在一并关闭…"
                  : (children.isEmpty
                    ? "关闭父终端"
                    : "一并关闭（父终端 + \(children.count) 个子终端）")
              )
              .fontWeight(.semibold)
              Spacer()
              if submittingAction == "close" { ProgressView() }
            }
            .padding(.vertical, 2)
          }
          .disabled(busy || !session.canWrite)
          .accessibilityIdentifier("subtask-close-all")
        }
      }
      .navigationTitle("关闭父终端")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
            .disabled(busy)
        }
      }
    }
    .navigationViewStyle(.stack)
    .interactiveDismissDisabled(busy)
    .clarityMask()
    .accessibilityIdentifier("terminal-subtask-close-sheet")
  }
}
