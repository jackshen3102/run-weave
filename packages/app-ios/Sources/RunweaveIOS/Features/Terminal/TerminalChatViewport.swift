import SwiftUI

struct TerminalChatViewport: View {
  let host: TerminalHostView
  let offline: Bool
  let failure: String?
  let notice: String?

  var body: some View {
    host
      .frame(minHeight: 24)
      .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 64)
      .ignoresSafeArea(.container, edges: .bottom)
      .overlay(alignment: .top) {
        if offline || failure != nil || notice != nil {
          VStack(alignment: .leading, spacing: 4) {
            if offline {
              Text("本地电脑暂时不可用").font(.caption).foregroundColor(.orange)
            }
            if let failure {
              Text(failure).font(.caption).foregroundColor(.red)
            }
            if let notice {
              Text(notice).font(.caption).foregroundColor(.orange)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.horizontal, 12).padding(.vertical, 8)
          .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
          .padding(.horizontal, 12).padding(.top, 6)
          .allowsHitTesting(false)
        }
      }
  }
}
