import SwiftUI
import UIKit

struct ConversationCopyActions: View {
  let message: TerminalConversation.Message
  let select: () -> Void
  @State private var copyFeedback: UUID?

  var body: some View {
    HStack(spacing: 20) {
      Button {
        UIPasteboard.general.string = message.text
        copyFeedback = UUID()
        UIAccessibility.post(notification: .announcement, argument: "已复制")
      } label: {
        Label(copyFeedback != nil ? "已复制" : message.role == "user" ? "复制提问" : "复制回复",
          systemImage: copyFeedback != nil ? "checkmark" : "doc.on.doc")
          .frame(minHeight: 44)
      }
      Button(action: select) {
        Label("选择文本", systemImage: "selection.pin.in.out").frame(minHeight: 44)
      }
    }
    .font(.subheadline)
    .task(id: copyFeedback) {
      guard copyFeedback != nil else { return }
      do { try await Task.sleep(nanoseconds: 1_500_000_000) } catch { return }
      copyFeedback = nil
    }
  }
}

/// One continuous, read-only selection range across Markdown blocks.
struct ConversationSelectableText: UIViewRepresentable {
  let text: String

  func makeUIView(context: Context) -> UITextView {
    let view = UITextView()
    view.isEditable = false
    view.isSelectable = true
    view.font = .preferredFont(forTextStyle: .body)
    view.adjustsFontForContentSizeCategory = true
    view.textContainerInset = UIEdgeInsets(top: 16, left: 15, bottom: 16, right: 15)
    view.text = text
    return view
  }

  func updateUIView(_ view: UITextView, context: Context) {
    if view.text != text { view.text = text }
  }
}
