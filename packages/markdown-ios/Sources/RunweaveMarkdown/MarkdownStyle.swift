import MarkdownUI
import SwiftUI
import UIKit

public enum MarkdownDensity: Sendable, Equatable {
  /// Full-page / long document reading: file previews, Suiji Markdown attachments, work reports, conversation reader.
  case document
  /// Embedded / card / list rows: scheduled task summaries & prompts, continuation attempts, quick runs, side chat, code review, Suiji followups & reviews.
  case compact
}

public struct MarkdownPalette: Sendable, Equatable {
  public var text: Color
  public var secondaryText: Color
  public var link: Color
  public var codeBackground: Color
  public var inlineCodeBackground: Color
  public var tableBorder: Color
  public var tableRowEven: Color
  public var tableRowOdd: Color
  public var quoteBar: Color

  public init(
    text: Color,
    secondaryText: Color,
    link: Color,
    codeBackground: Color,
    inlineCodeBackground: Color,
    tableBorder: Color,
    tableRowEven: Color,
    tableRowOdd: Color,
    quoteBar: Color
  ) {
    self.text = text
    self.secondaryText = secondaryText
    self.link = link
    self.codeBackground = codeBackground
    self.inlineCodeBackground = inlineCodeBackground
    self.tableBorder = tableBorder
    self.tableRowEven = tableRowEven
    self.tableRowOdd = tableRowOdd
    self.quoteBar = quoteBar
  }

  public static let system = MarkdownPalette(
    text: Color(uiColor: .label),
    secondaryText: Color(uiColor: .secondaryLabel),
    link: Color.accentColor,
    codeBackground: Color(uiColor: .secondarySystemBackground),
    inlineCodeBackground: Color(uiColor: .secondarySystemBackground),
    tableBorder: Color.secondary.opacity(0.35),
    tableRowEven: Color(uiColor: .systemBackground),
    tableRowOdd: Color(uiColor: .secondarySystemBackground),
    quoteBar: Color.secondary.opacity(0.45)
  )
}

enum MarkdownStyle {
  static func theme(density: MarkdownDensity, palette: MarkdownPalette) -> Theme {
    let isCompact = density == .compact
    let h1Scale: Double = isCompact ? 1.22 : 1.65
    let h2Scale: Double = isCompact ? 1.14 : 1.40
    let h3Scale: Double = isCompact ? 1.07 : 1.20
    let h4Scale: Double = isCompact ? 1.00 : 1.05
    let headingTop: CGFloat = isCompact ? 12 : 20
    let headingBottom: CGFloat = isCompact ? 6 : 12
    let blockBottom: CGFloat = isCompact ? 8 : 14
    let lineSpacing: Double = isCompact ? 0.18 : 0.25

    return Theme()
      .text {
        ForegroundColor(palette.text)
        BackgroundColor(nil)
      }
      .code {
        FontFamilyVariant(.monospaced)
        FontSize(.em(0.86))
        BackgroundColor(palette.inlineCodeBackground)
      }
      .strong {
        FontWeight(.semibold)
      }
      .link {
        ForegroundColor(palette.link)
      }
      .heading1 { configuration in
        VStack(alignment: .leading, spacing: 0) {
          configuration.label
            .relativePadding(.bottom, length: .em(isCompact ? 0.15 : 0.28))
            .relativeLineSpacing(.em(0.125))
            .markdownMargin(top: headingTop, bottom: headingBottom)
            .markdownTextStyle {
              FontWeight(.semibold)
              FontSize(.em(h1Scale))
            }
          if !isCompact {
            Divider().overlay(palette.tableBorder)
          }
        }
      }
      .heading2 { configuration in
        VStack(alignment: .leading, spacing: 0) {
          configuration.label
            .relativePadding(.bottom, length: .em(isCompact ? 0.12 : 0.24))
            .relativeLineSpacing(.em(0.125))
            .markdownMargin(top: headingTop, bottom: headingBottom)
            .markdownTextStyle {
              FontWeight(.semibold)
              FontSize(.em(h2Scale))
            }
          if !isCompact {
            Divider().overlay(palette.tableBorder)
          }
        }
      }
      .heading3 { configuration in
        configuration.label
          .relativeLineSpacing(.em(0.125))
          .markdownMargin(top: headingTop, bottom: headingBottom)
          .markdownTextStyle {
            FontWeight(.semibold)
            FontSize(.em(h3Scale))
          }
      }
      .heading4 { configuration in
        configuration.label
          .relativeLineSpacing(.em(0.125))
          .markdownMargin(top: isCompact ? 10 : 16, bottom: headingBottom)
          .markdownTextStyle {
            FontWeight(.semibold)
            FontSize(.em(h4Scale))
          }
      }
      .heading5 { configuration in
        configuration.label
          .relativeLineSpacing(.em(0.125))
          .markdownMargin(top: isCompact ? 8 : 14, bottom: headingBottom)
          .markdownTextStyle {
            FontWeight(.semibold)
            FontSize(.em(0.92))
          }
      }
      .heading6 { configuration in
        configuration.label
          .relativeLineSpacing(.em(0.125))
          .markdownMargin(top: isCompact ? 8 : 14, bottom: headingBottom)
          .markdownTextStyle {
            FontWeight(.semibold)
            FontSize(.em(0.88))
            ForegroundColor(palette.secondaryText)
          }
      }
      .paragraph { configuration in
        configuration.label
          .fixedSize(horizontal: false, vertical: true)
          .relativeLineSpacing(.em(lineSpacing))
          .markdownMargin(top: 0, bottom: blockBottom)
      }
      .blockquote { configuration in
        HStack(spacing: 0) {
          RoundedRectangle(cornerRadius: 4)
            .fill(palette.quoteBar)
            .relativeFrame(width: .em(0.2))
          configuration.label
            .markdownTextStyle { ForegroundColor(palette.secondaryText) }
            .relativePadding(.horizontal, length: .em(0.85))
        }
        .fixedSize(horizontal: false, vertical: true)
        .markdownMargin(top: 0, bottom: blockBottom)
      }
      .listItem { configuration in
        configuration.label
          .markdownMargin(top: .em(isCompact ? 0.18 : 0.25))
      }
      .taskListMarker { configuration in
        Image(systemName: configuration.isCompleted ? "checkmark.square.fill" : "square")
          .symbolRenderingMode(.hierarchical)
          .foregroundStyle(palette.link, palette.secondaryText.opacity(0.35))
          .imageScale(.small)
          .relativeFrame(minWidth: .em(1.5), alignment: .trailing)
      }
      .thematicBreak {
        Divider()
          .relativeFrame(height: .em(0.15))
          .overlay(palette.tableBorder)
          .markdownMargin(top: isCompact ? 12 : 20, bottom: isCompact ? 12 : 20)
      }
  }
}
