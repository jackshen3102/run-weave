import Clarity
import RunweaveMarkdown
import SwiftUI
import UIKit

struct SubtaskReceiptSheetTarget: Identifiable, Equatable {
  let taskID: String
  let dispatchID: String
  let childSessionID: String?

  var id: String { "\(taskID)::\(dispatchID)" }
}

struct TerminalSubtaskReceiptSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  let target: SubtaskReceiptSheetTarget

  @State private var detail: TaskDispatchReceiptDetail?
  @State private var failure: String?
  @State private var copiedBanner: String?

  private func load() async {
    guard let api = session.api, session.authenticated else {
      failure = "当前未连接到电脑，无法读取回执详情。"
      return
    }
    do {
      detail = try await TerminalTaskService(api: api).receiptDetail(
        taskID: target.taskID,
        dispatchID: target.dispatchID
      )
      failure = nil
    } catch {
      if !(error is CancellationError) {
        failure = displayError(error)
      }
    }
  }

  private func copyText(_ text: String, label: String) {
    UIPasteboard.general.string = text
    copiedBanner = "已复制\(label)"
    Task { @MainActor in
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      if copiedBanner == "已复制\(label)" { copiedBanner = nil }
    }
  }

  var body: some View {
    NavigationView {
      List {
        if let copiedBanner {
          Section {
            Label(copiedBanner, systemImage: "checkmark.circle.fill")
              .font(.caption)
              .foregroundColor(.green)
          }
        }
        if let failure {
          Section {
            Text(failure)
              .font(.caption)
              .foregroundColor(.red)
          }
        }
        if let detail {
          Section("回执概览") {
            VStack(alignment: .leading, spacing: 6) {
              Text(detail.goal)
                .font(.headline)
              HStack(spacing: 8) {
                Text(detail.summary.outcomeLabel)
                  .font(.caption2.weight(.semibold))
                  .padding(.horizontal, 6)
                  .padding(.vertical, 2)
                  .background((detail.summary.isFailure ? Color.red : Color.green).opacity(0.16))
                  .foregroundColor(detail.summary.isFailure ? .red : .green)
                  .cornerRadius(4)
                Text(detail.provider.uppercased())
                  .font(.caption2.weight(.semibold))
                  .foregroundColor(.secondary)
                if detail.summary.needsDecision {
                  Text("需决策")
                    .font(.caption2.weight(.semibold))
                    .foregroundColor(.orange)
                }
              }
              Text("任务：\(detail.taskId) · 轮次：\(detail.dispatchId)")
                .font(.caption2.monospaced())
                .foregroundColor(.secondary)
              Text("完成时间：\(detail.summary.completedAt)")
                .font(.caption2)
                .foregroundColor(.secondary)
            }
            .padding(.vertical, 2)

            if let error = detail.summary.error {
              VStack(alignment: .leading, spacing: 3) {
                Text("错误（\(error.code)）")
                  .font(.caption.weight(.semibold))
                  .foregroundColor(.red)
                Text(error.message)
                  .font(.caption)
                  .foregroundColor(.red)
              }
            }
          }

          Section("Git 快照") {
            let git = detail.summary.git
            HStack {
              Text("分支")
              Spacer()
              Text(git.branch ?? "未知").foregroundColor(.secondary).font(.caption.monospaced())
            }
            HStack {
              Text("HEAD")
              Spacer()
              Text(git.headCommit.map { String($0.prefix(10)) } ?? "未知")
                .foregroundColor(.secondary)
                .font(.caption.monospaced())
            }
            HStack {
              Text("工作区未提交文件")
              Spacer()
              Text("\(git.workspaceDirtyFilesCount)").foregroundColor(.secondary)
            }
            if !detail.gitNote.isEmpty {
              Text(detail.gitNote)
                .font(.caption2)
                .foregroundColor(.orange)
            }
          }

          Section("执行动作") {
            if detail.summary.actionsStatus == "actions_unavailable" {
              Text("未能从会话历史读取工具动作记录（不代表零改动，请结合 Git 状态核对）。")
                .font(.caption)
                .foregroundColor(.orange)
            }
            if !detail.actionsDigest.isEmpty {
              Text(detail.actionsDigest)
                .font(.caption)
                .foregroundColor(.secondary)
            }
            if !detail.summary.actions.editedFiles.isEmpty {
              DisclosureGroup("修改文件（\(detail.summary.actions.editedFiles.count)）") {
                ForEach(detail.summary.actions.editedFiles, id: \.self) { file in
                  Text(file)
                    .font(.caption2.monospaced())
                    .textSelection(.enabled)
                }
              }
            }
            if !detail.summary.actions.commands.isEmpty {
              DisclosureGroup("执行命令（\(detail.summary.actions.commands.count)）") {
                ForEach(Array(detail.summary.actions.commands.enumerated()), id: \.offset) { _, cmd in
                  VStack(alignment: .leading, spacing: 3) {
                    Text(cmd.command)
                      .font(.caption2.monospaced())
                      .textSelection(.enabled)
                    if let code = cmd.exitCode {
                      Text("退出码：\(code)")
                        .font(.caption2)
                        .foregroundColor(code == 0 ? .secondary : .red)
                    }
                    if let excerpt = cmd.failedExcerpt, !excerpt.isEmpty {
                      Text(excerpt)
                        .font(.caption2.monospaced())
                        .foregroundColor(.red)
                    } else if let excerpt = cmd.outputExcerpt, !excerpt.isEmpty {
                      Text(excerpt)
                        .font(.caption2.monospaced())
                        .foregroundColor(.secondary)
                    }
                  }
                  .padding(.vertical, 2)
                }
              }
            }
            if !detail.readFiles.isEmpty {
              DisclosureGroup("阅读文件（\(detail.readFiles.count)）") {
                ForEach(detail.readFiles, id: \.self) { file in
                  Text(file)
                    .font(.caption2.monospaced())
                }
              }
            }
          }

          Section("末轮回复") {
            let replyText = detail.finalReply ?? detail.summary.finalSummary
            if let replyText, !replyText.isEmpty {
              RunweaveMarkdownView(replyText, density: .compact)
                .accessibilityIdentifier("subtask-receipt-final-reply")
              Button {
                copyText(replyText, label: "末轮回复")
              } label: {
                Label("复制完整回复", systemImage: "doc.on.doc")
              }
              .accessibilityIdentifier("subtask-receipt-copy-reply")
            } else {
              Text("无末轮回复正文")
                .font(.caption)
                .foregroundColor(.secondary)
            }

            if !detail.deliveryText.isEmpty {
              Button {
                copyText(detail.deliveryText, label: "回执投递文本")
              } label: {
                Label("复制完整投递文本", systemImage: "doc.on.clipboard")
              }
              .accessibilityIdentifier("subtask-receipt-copy-delivery")
            }
          }

          if let childID = detail.terminalSessionId ?? target.childSessionID,
            session.home.terminal(childID) != nil
          {
            Section {
              Button {
                dismiss()
                Task { await session.openTerminal(childID) }
              } label: {
                Label("跳转到子终端", systemImage: "arrow.right.circle")
              }
              .accessibilityIdentifier("subtask-receipt-jump-child")
            }
          }
        } else if failure == nil {
          Section {
            ProgressView("正在加载回执详情…")
          }
        }
      }
      .navigationTitle("子任务回执")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("关闭") { dismiss() }
        }
      }
      .refreshable { await load() }
    }
    .navigationViewStyle(.stack)
    .task(id: target.id) { await load() }
    .clarityMask()
    .accessibilityIdentifier("terminal-subtask-receipt-sheet")
  }
}
