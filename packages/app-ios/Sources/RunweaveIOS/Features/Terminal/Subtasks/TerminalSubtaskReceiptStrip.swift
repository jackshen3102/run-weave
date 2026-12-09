import Clarity
import SwiftUI

struct TerminalSubtaskReceiptStrip: View {
  @ObservedObject var session: AppSession
  let parentTerminalID: String
  let receipts: [TerminalSubtaskReceiptItem]
  let onOpenReceipt: (SubtaskReceiptSheetTarget) -> Void

  @State private var selectedIndex = 0
  @State private var deliveringID: String?
  @State private var duplicateConfirmItem: TerminalSubtaskReceiptItem?
  @State private var noticeText: String?
  @State private var noticeIsError = false

  private var currentItem: TerminalSubtaskReceiptItem? {
    guard !receipts.isEmpty else { return nil }
    let safeIndex = min(max(0, selectedIndex), receipts.count - 1)
    return receipts[safeIndex]
  }

  private func statusLabel(for item: TerminalSubtaskReceiptItem) -> String {
    if item.isPending { return "待送入" }
    let reason = item.dispatch.sourceDelivery?.manualReasonLabel ?? "需手动查看"
    return "需手动查看（\(reason)）"
  }

  private func deliverNow(_ item: TerminalSubtaskReceiptItem, confirmPotentialDuplicate: Bool) {
    guard deliveringID == nil else { return }
    if item.isDeliveryUnknown && !confirmPotentialDuplicate {
      duplicateConfirmItem = item
      return
    }
    guard let api = session.api, session.canWrite else {
      noticeIsError = true
      noticeText = "当前离线或不可写入，请稍后重试。"
      return
    }
    deliveringID = item.id
    noticeText = nil
    Task { @MainActor in
      defer { deliveringID = nil }
      do {
        let response = try await TerminalTaskService(api: api).deliverDispatchNow(
          taskID: item.task.taskId,
          dispatchID: item.dispatch.dispatchId,
          confirmPotentialDuplicate: confirmPotentialDuplicate
        )
        session.subtasks.upsert(response.task)
        session.subtasks.scheduleRefresh(session: session)
        noticeText = nil
      } catch let failure as TerminalTaskFailure {
        if failure.isDuplicateDeliveryConfirmationRequired && !confirmPotentialDuplicate {
          duplicateConfirmItem = item
        } else if failure.isParentBusy {
          noticeIsError = false
          noticeText = "父终端正在运行中，请待空闲后再点立即送入。"
        } else {
          noticeIsError = true
          noticeText = failure.message
        }
      } catch {
        if !(error is CancellationError) {
          noticeIsError = true
          noticeText = displayError(error)
        }
      }
    }
  }

  var body: some View {
    if let item = currentItem {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(statusLabel(for: item))
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background((item.isPending ? Color.blue : (item.isFailed ? Color.red : Color.orange)).opacity(0.18))
            .foregroundColor(item.isPending ? .blue : (item.isFailed ? .red : .orange))
            .cornerRadius(4)
            .fixedSize()
            .accessibilityIdentifier(
              item.isPending ? "subtask-receipt-pending-badge" : "subtask-receipt-manual-badge"
            )

          if item.dispatch.sourceDelivery?.receipt?.needsDecision == true {
            Text("需决策")
              .font(.caption2.weight(.semibold))
              .foregroundColor(.orange)
              .fixedSize()
          }

          Text(item.task.goal)
            .font(.caption)
            .lineLimit(1)
            .foregroundColor(.primary)

          Spacer(minLength: 4)

          if receipts.count > 1 {
            HStack(spacing: 2) {
              Button {
                selectedIndex = (selectedIndex - 1 + receipts.count) % receipts.count
              } label: {
                Image(systemName: "chevron.left").font(.caption2).padding(4)
              }
              .accessibilityLabel("上一条回执")
              Text("\(min(selectedIndex, receipts.count - 1) + 1)/\(receipts.count)")
                .font(.caption2.monospacedDigit())
                .foregroundColor(.secondary)
              Button {
                selectedIndex = (selectedIndex + 1) % receipts.count
              } label: {
                Image(systemName: "chevron.right").font(.caption2).padding(4)
              }
              .accessibilityLabel("下一条回执")
            }
          }
        }

        HStack(spacing: 10) {
          Button("查看回执") {
            onOpenReceipt(
              SubtaskReceiptSheetTarget(
                taskID: item.task.taskId,
                dispatchID: item.dispatch.dispatchId,
                childSessionID: item.task.terminalSessionId
              )
            )
          }
          .font(.caption.weight(.medium))
          .accessibilityIdentifier("subtask-receipt-view-\(item.task.taskId)")

          if item.isManualOnly {
            Button(deliveringID == item.id ? "送入中…" : "立即送入") {
              deliverNow(item, confirmPotentialDuplicate: false)
            }
            .font(.caption.weight(.semibold))
            .disabled(deliveringID != nil || !session.canWrite)
            .accessibilityIdentifier("subtask-receipt-deliver-\(item.task.taskId)")

            if let completedAt = item.dispatch.sourceDelivery?.receipt?.completedAt {
              Button("忽略") {
                session.subtasks.dismissReceipt(
                  taskID: item.task.taskId,
                  dispatchID: item.dispatch.dispatchId,
                  completedAt: completedAt
                )
                noticeText = nil
              }
              .font(.caption)
              .foregroundColor(.secondary)
              .disabled(deliveringID != nil)
              .accessibilityIdentifier("subtask-receipt-dismiss-\(item.task.taskId)")
            }
          }

          if let childID = item.task.terminalSessionId, session.home.terminal(childID) != nil {
            Spacer(minLength: 0)
            Button("子终端") {
              Task { await session.openTerminal(childID) }
            }
            .font(.caption)
            .accessibilityIdentifier("subtask-receipt-open-child-\(item.task.taskId)")
          }
        }

        if let noticeText {
          Text(noticeText)
            .font(.caption2)
            .foregroundColor(noticeIsError ? .red : .orange)
            .accessibilityIdentifier("subtask-receipt-notice")
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
      .background(TerminalAppearance.background)
      .overlay(alignment: .bottom) {
        Rectangle().fill(TerminalAppearance.border).frame(height: 0.5)
      }
      .clarityMask()
      .accessibilityIdentifier("terminal-subtask-receipt-strip")
      .onChange(of: receipts.count) { count in
        if count > 0 && selectedIndex >= count {
          selectedIndex = 0
        }
      }
      .alert(
        "确认再次送入？",
        isPresented: Binding(
          get: { duplicateConfirmItem != nil },
          set: { if !$0 { duplicateConfirmItem = nil } }
        )
      ) {
        Button("取消", role: .cancel) { duplicateConfirmItem = nil }
        Button("确认再次送入", role: .destructive) {
          guard let item = duplicateConfirmItem else { return }
          duplicateConfirmItem = nil
          deliverNow(item, confirmPotentialDuplicate: true)
        }
      } message: {
        Text("上次投递状态不确定，可能已写入父终端。确认后将再次把该回执送入父终端。")
      }
    }
  }
}
