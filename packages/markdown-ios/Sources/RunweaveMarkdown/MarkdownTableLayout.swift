import MarkdownUI
import SwiftUI

/// Measure row height at the capped text width (260pt), including during the Grid's ideal-size pass.
@available(iOS 16.0, *)
struct MarkdownTableCellLayout: Layout {
  let maxWidth: CGFloat

  init(maxWidth: CGFloat = 260) {
    self.maxWidth = maxWidth
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard let cell = subviews.first else { return .zero }
    let width = min(cell.sizeThatFits(.unspecified).width, maxWidth)
    let size = cell.sizeThatFits(ProposedViewSize(width: width, height: nil))
    return CGSize(width: width, height: size.height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    subviews.first?.place(at: bounds.origin, proposal: ProposedViewSize(width: bounds.width, height: nil))
  }
}

struct MarkdownTableContainer<Content: View>: View {
  let palette: MarkdownPalette
  let content: () -> Content

  init(palette: MarkdownPalette, @ViewBuilder content: @escaping () -> Content) {
    self.palette = palette
    self.content = content
  }

  var body: some View {
    ScrollView(.horizontal, showsIndicators: true) {
      content()
        .fixedSize(horizontal: true, vertical: true)
        .markdownTableBorderStyle(.init(color: palette.tableBorder))
        .markdownTableBackgroundStyle(
          .alternatingRows(palette.tableRowEven, palette.tableRowOdd)
        )
    }
  }
}
