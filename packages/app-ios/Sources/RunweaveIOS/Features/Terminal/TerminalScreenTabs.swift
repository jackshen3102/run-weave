import SwiftUI

struct TerminalScreenTabs: View {
  let tab: String
  let changeCount: Int?
  let select: (String) -> Void

  var body: some View {
    HStack(spacing: 20) {
      ForEach(["Chat", "Changes", "Files", "Commands"], id: \.self) { value in tabButton(value) }
      Spacer(minLength: 0)
    }
    .buttonStyle(.plain).padding(.horizontal, 16)
    .overlay(alignment: .bottom) {
      Rectangle().fill(TerminalAppearance.border).frame(height: 0.5)
    }
  }

  private func tabButton(_ value: String) -> some View {
    Button {
      select(value)
    } label: {
      HStack(spacing: 5) {
        Text(value == "Chat" ? "终端" : value == "Changes" ? "变更" : value == "Files" ? "文件" : "快捷指令")
        if value == "Changes" {
          Text(changeCount.map(String.init) ?? "0").font(.caption2)
            .padding(.horizontal, 5).padding(.vertical, 2)
            .background(TerminalAppearance.panel).cornerRadius(5)
            .opacity(changeCount == nil ? 0 : 1)
            .accessibilityHidden(changeCount == nil)
            .accessibilityIdentifier("terminal-changes-count")
        }
      }
      .font(.subheadline.weight(tab == value ? .semibold : .regular))
      .foregroundColor(tab == value ? Color.primary : Color.secondary)
      .frame(minHeight: 44)
      .overlay(alignment: .bottom) {
        if tab == value { Rectangle().fill(TerminalAppearance.accent).frame(height: 2) }
      }
    }
    .accessibilityAddTraits(tab == value ? .isSelected : [])
    .accessibilityIdentifier("terminal-tab-\(value)")
  }
}
