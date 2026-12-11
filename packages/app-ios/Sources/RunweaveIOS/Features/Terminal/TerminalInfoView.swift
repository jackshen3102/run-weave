import SwiftUI
import UIKit

struct TerminalInfoView: View {
  @Environment(\.dismiss) private var dismiss
  let terminalID: String
  var cwd: String = ""
  @State private var copiedID = false
  @State private var copiedCwd = false

  var body: some View {
    NavigationView {
      Form {
        Section(header: Text("终端 ID")) {
          Text(terminalID)
            .font(.system(.body, design: .monospaced))
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("terminal-info-id")
          Button {
            UIPasteboard.general.string = terminalID
            copiedID = true
            Task {
              try? await Task.sleep(nanoseconds: 1_800_000_000)
              copiedID = false
            }
          } label: {
            Label(copiedID ? "已复制" : "复制终端 ID", systemImage: copiedID ? "checkmark" : "doc.on.doc")
          }
          .accessibilityIdentifier("terminal-info-copy-id")
        }
        if !cwd.isEmpty {
          Section(header: Text("工作目录")) {
            Text(cwd)
              .font(.system(.footnote, design: .monospaced))
              .textSelection(.enabled)
              .fixedSize(horizontal: false, vertical: true)
            Button {
              UIPasteboard.general.string = cwd
              copiedCwd = true
              Task {
                try? await Task.sleep(nanoseconds: 1_800_000_000)
                copiedCwd = false
              }
            } label: {
              Label(copiedCwd ? "已复制" : "复制工作目录", systemImage: copiedCwd ? "checkmark" : "doc.on.doc")
            }
          }
        }
      }
      .navigationTitle("终端信息")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .navigationBarTrailing) {
          Button("关闭") { dismiss() }
        }
      }
    }.navigationViewStyle(.stack)
  }
}
