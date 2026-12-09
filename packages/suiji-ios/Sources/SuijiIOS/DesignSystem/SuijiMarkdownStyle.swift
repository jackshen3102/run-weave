import Clarity
import RunweaveMarkdown
import SwiftUI

extension MarkdownPalette {
  static let suiji = MarkdownPalette(
    text: SuijiTheme.ink,
    secondaryText: Color.secondary,
    link: SuijiTheme.green,
    codeBackground: SuijiTheme.pale.opacity(0.45),
    inlineCodeBackground: SuijiTheme.pale.opacity(0.65),
    tableBorder: SuijiTheme.border,
    tableRowEven: SuijiTheme.surface,
    tableRowOdd: SuijiTheme.background,
    quoteBar: SuijiTheme.green.opacity(0.55)
  )
}

extension View {
  func suijiMarkdownEnvironment() -> some View {
    self
      .environment(\.markdownPalette, .suiji)
      .environment(\.markdownOverlayMask) { view in
        AnyView(view.clarityMask())
      }
  }
}
