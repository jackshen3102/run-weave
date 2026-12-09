import SwiftUI
import UIKit

struct MarkdownCodeBlock: View {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.markdownPalette) private var palette
  let code: String
  let rawLanguage: String?
  let density: MarkdownDensity

  @State private var highlighted: AttributedString?
  @State private var highlightedKey: TaskKey?
  @State private var copied = false
  @State private var copyResetTask: Task<Void, Never>?

  private struct TaskKey: Equatable {
    let code: String
    let language: String?
    let colorScheme: ColorScheme
    let fontSize: CGFloat
  }

  private var fontSize: CGFloat {
    density == .compact ? 12 : 13
  }

  private var resolvedLanguage: String? {
    CodeLanguageResolver.resolveMarkdownFence(rawLanguage)
  }

  private var displayLanguage: String {
    CodeLanguageResolver.displayLabel(for: rawLanguage) ?? "代码"
  }

  private var currentKey: TaskKey {
    TaskKey(code: code, language: resolvedLanguage, colorScheme: colorScheme, fontSize: fontSize)
  }

  private var activeHighlighted: AttributedString? {
    highlightedKey == currentKey ? highlighted : nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text(displayLanguage)
          .font(.caption.monospaced())
          .foregroundColor(palette.secondaryText)
          .lineLimit(1)
        Spacer(minLength: 8)
        Button {
          copyCode()
        } label: {
          Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
            .font(.caption)
            .foregroundColor(copied ? palette.link : palette.secondaryText)
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(copied ? "代码已复制" : "复制代码")
        .accessibilityIdentifier("markdown-code-copy")
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 7)

      Divider()
        .overlay(palette.tableBorder.opacity(0.6))

      ScrollView(.horizontal, showsIndicators: true) {
        Group {
          if let activeHighlighted {
            Text(activeHighlighted)
          } else {
            Text(verbatim: code)
              .font(.system(size: fontSize, design: .monospaced))
              .foregroundColor(palette.text)
          }
        }
        .lineSpacing(3)
        .fixedSize(horizontal: true, vertical: true)
        .textSelection(.enabled)
        .padding(density == .compact ? 12 : 14)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
    }
    .background(palette.codeBackground)
    .clipShape(RoundedRectangle(cornerRadius: 8))
    .overlay(
      RoundedRectangle(cornerRadius: 8)
        .stroke(palette.tableBorder.opacity(0.65), lineWidth: 0.5)
    )
    .task(id: currentKey) {
      let key = currentKey
      guard let language = key.language,
            key.code.utf8.count <= CodeSyntaxHighlighter.maxMarkdownBlockBytes
      else {
        highlighted = nil
        highlightedKey = key
        return
      }
      let result = await CodeSyntaxHighlighter.shared.highlightMarkdown(
        key.code,
        language: language,
        colorScheme: key.colorScheme,
        fontSize: key.fontSize
      )
      guard !Task.isCancelled else { return }
      highlighted = result
      highlightedKey = key
    }
    .onDisappear {
      copyResetTask?.cancel()
      copyResetTask = nil
    }
  }

  private func copyCode() {
    UIPasteboard.general.string = code
    copied = true
    copyResetTask?.cancel()
    copyResetTask = Task { @MainActor in
      do { try await Task.sleep(nanoseconds: 1_500_000_000) } catch { return }
      copied = false
    }
  }
}
