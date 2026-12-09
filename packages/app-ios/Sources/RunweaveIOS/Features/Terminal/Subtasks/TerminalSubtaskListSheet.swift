import Clarity
import Combine
import SwiftUI

struct TerminalSubtaskListSheet: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  let parentTerminalID: String
  let onOpenReceipt: (SubtaskReceiptSheetTarget) -> Void

  @StateObject private var tasksState: StateProjection<[TerminalTask]>
  @State private var now = Date()

  init(
    session: AppSession,
    parentTerminalID: String,
    onOpenReceipt: @escaping (SubtaskReceiptSheetTarget) -> Void
  ) {
    self.session = session
    self.parentTerminalID = parentTerminalID
    self.onOpenReceipt = onOpenReceipt
    _tasksState = StateObject(
      wrappedValue: StateProjection(
        changes: Publishers.Merge(session.subtasks.changes, session.home.changes).eraseToAnyPublisher()
      ) {
        session.subtasks.tasks(forParent: parentTerminalID)
          .sorted { $0.updatedAt > $1.updatedAt }
      }
    )
  }

  private func idleRecycleLabel(for task: TerminalTask) -> String? {
    guard let raw = task.idleRecycleAt, !raw.isEmpty else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var date = formatter.date(from: raw)
    if date == nil {
      formatter.formatOptions = [.withInternetDateTime]
      date = formatter.date(from: raw)
    }
    guard let date else { return nil }
    let remaining = Int(date.timeIntervalSince(now))
    if remaining <= 0 { return "即将闲置回收" }
    if remaining < 60 { return "闲置回收：约 \(remaining) 秒后" }
    let minutes = (remaining + 59) / 60
    return "闲置回收：约 \(minutes) 分钟后"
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

  private func deliveryStateLabel(_ delivery: TaskDispatchSourceDelivery) -> String {
    switch delivery.state {
    case "pending": return "待送入"
    case "writing": return "送入中"
    case "delivered": return "已送达"
    case "manual_only": return "需手动（\(delivery.manualReasonLabel)）"
    case "not_ready": return "执行中"
    default: return delivery.state
    }
  }

  var body: some View {
    NavigationView {
      List {
        if tasksState.value.isEmpty {
          Section {
            Text("当前父终端暂无同工作区子任务。")
              .font(.caption)
              .foregroundColor(.secondary)
          }
        } else {
          ForEach(tasksState.value) { task in
            let childTerminal = task.terminalSessionId.flatMap { session.home.terminal($0) }
            let dispatchesWithReceipts = task.dispatches.reversed().filter {
              $0.sourceDelivery?.receipt != nil
            }
            Section {
              VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                  Text(childTerminal?.title ?? task.goal)
                    .font(.headline)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  Text(task.provider.uppercased())
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(Color.secondary.opacity(0.16))
                    .cornerRadius(4)
                  Text(task.isHumanControlled ? "人工接管" : "托管中")
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background((task.isHumanControlled ? Color.orange : Color.blue).opacity(0.16))
                    .foregroundColor(task.isHumanControlled ? .orange : .blue)
                    .cornerRadius(4)
                    .accessibilityIdentifier("subtask-list-control-\(task.taskId)")
                }

                if childTerminal?.title != task.goal {
                  Text(task.goal)
                    .font(.subheadline)
                    .foregroundColor(.primary)
                    .lineLimit(2)
                }

                HStack(spacing: 8) {
                  if let childTerminal {
                    TerminalStatusBadge(terminal: childTerminal)
                  } else {
                    Text(phaseLabel(task.phase))
                      .font(.caption2)
                      .foregroundColor(.secondary)
                  }
                  if let recycle = idleRecycleLabel(for: task) {
                    Text(recycle)
                      .font(.caption2)
                      .foregroundColor(.secondary)
                  }
                }

                if let childID = task.terminalSessionId, childTerminal != nil {
                  Button {
                    dismiss()
                    Task { await session.openTerminal(childID) }
                  } label: {
                    Label("切换到此子终端", systemImage: "arrow.right.circle.fill")
                      .font(.subheadline.weight(.medium))
                  }
                  .padding(.top, 2)
                  .accessibilityIdentifier("subtask-list-open-\(childID)")
                } else {
                  Text("子终端会话已结束")
                    .font(.caption2)
                    .foregroundColor(.secondary)
                }
              }
              .padding(.vertical, 2)

              ForEach(dispatchesWithReceipts) { dispatch in
                if let delivery = dispatch.sourceDelivery, let receipt = delivery.receipt {
                  HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                      Text("轮次 \(dispatch.dispatchId) · \(deliveryStateLabel(delivery))")
                        .font(.caption.weight(.medium))
                        .foregroundColor(receipt.isFailure ? .red : .primary)
                      if let summary = receipt.finalSummary, !summary.isEmpty {
                        Text(summary)
                          .font(.caption2)
                          .foregroundColor(.secondary)
                          .lineLimit(2)
                      }
                    }
                    Spacer(minLength: 4)
                    Button("查看回执") {
                      let receiptTarget = SubtaskReceiptSheetTarget(
                        taskID: task.taskId,
                        dispatchID: dispatch.dispatchId,
                        childSessionID: task.terminalSessionId
                      )
                      dismiss()
                      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        onOpenReceipt(receiptTarget)
                      }
                    }
                    .font(.caption)
                    .accessibilityIdentifier("subtask-list-receipt-\(task.taskId)-\(dispatch.dispatchId)")
                  }
                }
              }
            }
          }
        }
      }
      .navigationTitle("子任务（\(tasksState.value.count)）")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("关闭") { dismiss() }
        }
      }
      .refreshable {
        await session.subtasks.refreshNow(session: session)
      }
    }
    .navigationViewStyle(.stack)
    .task {
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 15_000_000_000)
        now = Date()
      }
    }
    .clarityMask()
    .accessibilityIdentifier("terminal-subtask-list-sheet")
  }
}
