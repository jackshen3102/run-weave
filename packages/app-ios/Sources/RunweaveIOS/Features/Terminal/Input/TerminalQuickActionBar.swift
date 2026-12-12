import SwiftUI

struct TerminalQuickActionBar: View {
  @Binding var mode: TerminalQuickActionMode
  @Binding var visible: Bool
  let enabled: Bool
  let sending: Bool
  let sendShortcut: (String) -> Void
  let sendReply: (String) -> Void

  var body: some View {
    HStack(spacing: 4) {
      if mode == .shortcuts {
        ShortcutBar(enabled: enabled, send: sendShortcut)
      } else {
        ScrollView(.horizontal, showsIndicators: false) {
          TerminalInstantReplyBar(enabled: enabled, sending: sending, send: sendReply)
        }
        .frame(height: 44)
      }
      Button {
        mode = mode == .shortcuts ? .replies : .shortcuts
      } label: {
        Image(systemName: mode == .shortcuts ? "bolt.fill" : "keyboard")
          .frame(width: 36, height: 44).contentShape(Rectangle())
      }
      .accessibilityLabel(mode == .shortcuts ? "切换到快捷回复" : "切换到快捷键")
      .accessibilityValue(mode == .shortcuts ? "快捷键" : "快捷回复")
      .accessibilityIdentifier("terminal-quick-actions-toggle")
      Button { visible = false } label: {
        Image(systemName: "chevron.down")
          .frame(width: 36, height: 44).contentShape(Rectangle())
      }
      .accessibilityLabel("收起快捷栏")
      .accessibilityIdentifier("terminal-quick-actions-collapse")
    }
    .padding(.horizontal, 8)
    .accessibilityIdentifier("terminal-quick-actions-bar")
  }

}

struct TerminalQuickActionsExpandButton: View {
  let mode: TerminalQuickActionMode
  let expand: () -> Void

  var body: some View {
    Button(action: expand) {
      Image(systemName: mode == .shortcuts ? "keyboard" : "bolt.fill")
        .frame(width: 44, height: 44)
    }
    .accessibilityLabel(mode == .shortcuts ? "展开快捷键" : "展开快捷回复")
    .accessibilityIdentifier("terminal-quick-actions-expand")
  }
}

struct TerminalReturnToBottomRow: View {
  @ObservedObject var controller: SessionController
  @ObservedObject private var localHistory: LocalHistoryScrollController
  let canWrite: Bool

  init(controller: SessionController, canWrite: Bool) {
    self.controller = controller
    self.localHistory = controller.localHistory
    self.canWrite = canWrite
  }

  var body: some View {
    if controller.scrolledBack {
      HStack {
        Spacer(minLength: 0)
        Button { controller.returnToBottom() } label: {
          HStack(spacing: 6) {
            if localHistory.hasPendingOutput {
              Circle().fill(Color.orange).frame(width: 7, height: 7)
            }
            Image(systemName: "arrow.down").font(.subheadline.weight(.semibold))
            Text(localHistory.hasPendingOutput ? "有新输出" : "回到底部")
              .font(.caption.weight(.semibold))
          }
          .foregroundColor(TerminalAppearance.accent)
          .padding(.horizontal, 12)
          .frame(minWidth: 44, minHeight: 36)
          .terminalGlass(in: Capsule())
          .contentShape(Capsule())
        }
        .accessibilityLabel(localHistory.hasPendingOutput ? "有新输出，回到底部" : "回到底部")
        .accessibilityIdentifier("terminal-return-to-bottom")
        .disabled(!controller.canReturnToBottomLocally && (!canWrite || !controller.canSend))
      }
    }
  }
}
