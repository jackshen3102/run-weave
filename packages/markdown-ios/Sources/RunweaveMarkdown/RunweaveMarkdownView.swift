import MarkdownUI
import OSLog
import SwiftUI

public struct RunweaveMarkdownView: View {
  private static let logger = Logger(subsystem: "com.runweave.markdown", category: "links")

  @Environment(\.markdownLinkHandler) private var environmentLinkHandler
  @Environment(\.markdownPalette) private var palette

  private let content: String
  private let density: MarkdownDensity
  private let preserveYAMLFrontMatter: Bool
  private let preserveSingleLineBreaks: Bool
  private let remoteImagePolicy: MarkdownRemoteImagePolicy
  private let onOpenLink: MarkdownLinkHandler?

  public init(
    _ content: String,
    density: MarkdownDensity = .document,
    preserveYAMLFrontMatter: Bool = false,
    preserveSingleLineBreaks: Bool = false,
    remoteImagePolicy: MarkdownRemoteImagePolicy = .blocked,
    onOpenLink: MarkdownLinkHandler? = nil
  ) {
    self.content = content
    self.density = density
    self.preserveYAMLFrontMatter = preserveYAMLFrontMatter
    self.preserveSingleLineBreaks = preserveSingleLineBreaks
    self.remoteImagePolicy = remoteImagePolicy
    self.onOpenLink = onOpenLink
  }

  private var preparedContent: String {
    MarkdownContentPreprocessor.prepare(
      content,
      preserveYAMLFrontMatter: preserveYAMLFrontMatter
    )
  }

  private var blockBottomMargin: CGFloat {
    density == .compact ? 10 : 16
  }

  public var body: some View {
    baseMarkdown
      .environment(\.openURL, OpenURLAction(handler: handleOpenURL))
  }

  @ViewBuilder
  private var baseMarkdown: some View {
    let rendered = Markdown(preparedContent)
      .font(density == .document ? .body : .subheadline)
      .textSelection(.enabled)
      .markdownSoftBreakMode(preserveSingleLineBreaks ? .lineBreak : .space)
      .markdownBlockStyle(\.codeBlock) { configuration in
        if configuration.language?.split(whereSeparator: { $0.isWhitespace }).first?.lowercased() == "mermaid" {
          MermaidCodeBlock(source: configuration.content)
            .id(configuration.content)
            .markdownMargin(top: 0, bottom: blockBottomMargin)
        } else {
          MarkdownCodeBlock(
            code: configuration.content,
            rawLanguage: configuration.language,
            density: density
          )
          .markdownMargin(top: 0, bottom: blockBottomMargin)
        }
      }
      .markdownBlockStyle(\.table) { configuration in
        MarkdownTableContainer(palette: palette) {
          configuration.label
        }
        .markdownMargin(top: 0, bottom: blockBottomMargin)
      }
      .markdownBlockStyle(\.tableCell) { configuration in
        tableCell(configuration)
          .markdownTextStyle {
            if configuration.row == 0 { FontWeight(.semibold) }
            BackgroundColor(nil)
          }
          .padding(.vertical, density == .compact ? 5 : 6)
          .padding(.horizontal, density == .compact ? 10 : 13)
          .relativeLineSpacing(.em(density == .compact ? 0.18 : 0.25))
      }
      .markdownTheme(MarkdownStyle.theme(density: density, palette: palette))

    switch remoteImagePolicy {
    case .blocked:
      rendered
        .markdownImageProvider(BlockedMarkdownImageProvider(palette: palette))
        .markdownInlineImageProvider(BlockedMarkdownInlineImageProvider())
    }
  }

  @ViewBuilder
  private func tableCell(_ configuration: TableCellConfiguration) -> some View {
    if #available(iOS 16.0, *) {
      MarkdownTableCellLayout { configuration.label }
    } else {
      configuration.label
    }
  }

  private func handleOpenURL(_ url: URL) -> OpenURLAction.Result {
    guard let target = Self.classifyLink(url) else {
      return .discarded
    }
    let handler = onOpenLink ?? environmentLinkHandler
    guard let handler else {
      #if DEBUG
      Self.logger.warning("RunweaveMarkdownView: missing markdownLinkHandler for link target; discarding to prevent external navigation.")
      #endif
      return .discarded
    }
    return handler(target) == .handled ? .handled : .discarded
  }

  static func classifyLink(_ url: URL) -> MarkdownLinkTarget? {
    if url.isFileURL || (url.scheme == nil && url.absoluteString.hasPrefix("/") && !url.absoluteString.hasPrefix("//")) {
      return .localFile(url)
    }
    if let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
      return .web(url)
    }
    return nil
  }
}

private struct BlockedMarkdownImageProvider: ImageProvider {
  let palette: MarkdownPalette

  func makeImage(url: URL?) -> some View {
    HStack(spacing: 6) {
      Image(systemName: "photo")
      Text("已阻止加载远程图片")
    }
    .font(.caption)
    .foregroundColor(palette.secondaryText)
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .background(palette.codeBackground)
    .clipShape(RoundedRectangle(cornerRadius: 6))
    .overlay(
      RoundedRectangle(cornerRadius: 6)
        .stroke(palette.tableBorder.opacity(0.65), lineWidth: 0.5)
    )
    .accessibilityIdentifier("markdown-blocked-image")
  }
}

private struct BlockedMarkdownInlineImageProvider: InlineImageProvider {
  func image(with url: URL, label: String) async throws -> Image {
    Image(systemName: "photo")
  }
}
