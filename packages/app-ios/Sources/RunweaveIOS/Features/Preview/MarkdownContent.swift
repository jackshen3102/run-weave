import MarkdownUI
import SwiftUI

/// Shared rendering for file previews and Agent conversation messages.
struct MarkdownContent: View {
  let content: String

  var body: some View {
    Markdown(content)
      .textSelection(.enabled)
      .markdownBlockStyle(\.codeBlock) { configuration in
        if configuration.language?.split(whereSeparator: { $0.isWhitespace }).first?.lowercased() == "mermaid" {
          MermaidCodeBlock(source: configuration.content)
            .id(configuration.content)
            .markdownMargin(top: 0, bottom: 16)
        } else {
          HighlightedMarkdownCodeBlock(
            code: configuration.content,
            rawLanguage: configuration.language
          )
          .markdownMargin(top: 0, bottom: 16)
        }
      }
      .markdownBlockStyle(\.table) { configuration in
        ScrollView(.horizontal) {
          configuration.label
            .fixedSize(horizontal: true, vertical: true)
            .markdownTableBorderStyle(.init(color: Color.secondary.opacity(0.35)))
            .markdownTableBackgroundStyle(
              .alternatingRows(Color(uiColor: .systemBackground), Color(uiColor: .secondarySystemBackground))
            )
        }
        .markdownMargin(top: 0, bottom: 16)
      }
      .markdownBlockStyle(\.tableCell) { configuration in
        tableCell(configuration)
          .markdownTextStyle {
            if configuration.row == 0 { FontWeight(.semibold) }
            BackgroundColor(nil)
          }
          .padding(.vertical, 6)
          .padding(.horizontal, 13)
          .relativeLineSpacing(.em(0.25))
      }
      .markdownTheme(.gitHub)
  }

  @ViewBuilder private func tableCell(_ configuration: TableCellConfiguration) -> some View {
    if #available(iOS 16.0, *) {
      MarkdownTableCellLayout { configuration.label }
    } else {
      configuration.label
    }
  }
}

/// Measure row height at the capped text width, including during the Grid's ideal-size pass.
@available(iOS 16.0, *)
private struct MarkdownTableCellLayout: Layout {
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard let cell = subviews.first else { return .zero }
    let width = min(cell.sizeThatFits(.unspecified).width, 260)
    let size = cell.sizeThatFits(ProposedViewSize(width: width, height: nil))
    return CGSize(width: width, height: size.height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: nil))
  }
}

private struct HighlightedMarkdownCodeBlock: View {
  @Environment(\.colorScheme) private var colorScheme
  let code: String
  let rawLanguage: String?

  private let fontSize: CGFloat = 13

  @State private var highlighted: AttributedString?
  @State private var highlightedKey: TaskKey?

  private struct TaskKey: Equatable {
    let code: String
    let language: String?
    let colorScheme: ColorScheme
  }

  private var resolvedLanguage: String? {
    CodeLanguageResolver.resolveMarkdownFence(rawLanguage)
  }

  private var currentKey: TaskKey {
    TaskKey(code: code, language: resolvedLanguage, colorScheme: colorScheme)
  }

  private var activeHighlighted: AttributedString? {
    highlightedKey == currentKey ? highlighted : nil
  }

  var body: some View {
    ScrollView(.horizontal) {
      Group {
        if let activeHighlighted {
          Text(activeHighlighted)
        } else {
          Text(verbatim: code)
            .font(.system(size: fontSize, design: .monospaced))
        }
      }
      .lineSpacing(3)
      .fixedSize(horizontal: true, vertical: true)
      .textSelection(.enabled)
      .padding(16)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(Color(uiColor: .secondarySystemBackground))
    .clipShape(RoundedRectangle(cornerRadius: 6))
    .task(id: currentKey) {
      let key = currentKey
      guard let language = key.language else {
        highlighted = nil
        highlightedKey = key
        return
      }
      let result = await CodeSyntaxHighlighter.shared.highlightMarkdown(
        key.code,
        language: language,
        colorScheme: key.colorScheme,
        fontSize: fontSize
      )
      guard !Task.isCancelled else { return }
      highlighted = result
      highlightedKey = key
    }
  }
}
