import SwiftUI

/// Only the entry label observes polling, keeping the open main editor and UIKit menus intact.
struct SideChatComposerLabel: View {
  @ObservedObject var model: SideChatModel
  var body: some View {
    ZStack(alignment: .topTrailing) {
      Image(systemName: "bubble.left.and.bubble.right")
        .font(.system(size: 16, weight: .medium))
        .frame(width: 36, height: 44)
      if model.unread {
        Circle()
          .fill(Color.orange)
          .frame(width: 7, height: 7)
          .offset(x: -4, y: 9)
      }
    }
    .accessibilityLabel(model.unread ? "旁聊，有新回复" : "旁聊")
  }
}
