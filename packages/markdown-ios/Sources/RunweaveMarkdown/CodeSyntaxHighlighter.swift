import CryptoKit
import Foundation
import HighlightSwift
import SwiftUI
import UIKit

public enum CodeLanguageResolver {
  private static let plainTextExtensions: Set<String> = ["txt", "log", "csv", "tsv"]

  private static let exactFilenameMap: [String: String] = [
    "dockerfile": "dockerfile",
    "makefile": "makefile",
    "gnumakefile": "makefile",
  ]

  private static let tokenMap: [String: String] = [
    "py": "python",
    "pyi": "python",
    "pyw": "python",
    "python": "python",
    "python3": "python",
    "ts": "typescript",
    "tsx": "typescript",
    "mts": "typescript",
    "cts": "typescript",
    "typescript": "typescript",
    "typescriptreact": "typescript",
    "js": "javascript",
    "jsx": "javascript",
    "mjs": "javascript",
    "cjs": "javascript",
    "javascript": "javascript",
    "javascriptreact": "javascript",
    "sh": "bash",
    "bash": "bash",
    "zsh": "bash",
    "shell": "bash",
    "yml": "yaml",
    "yaml": "yaml",
    "rb": "ruby",
    "ruby": "ruby",
    "rs": "rust",
    "rust": "rust",
    "kt": "kotlin",
    "kts": "kotlin",
    "kotlin": "kotlin",
    "cs": "csharp",
    "csharp": "csharp",
    "c#": "csharp",
    "h": "c",
    "c": "c",
    "hpp": "cpp",
    "hh": "cpp",
    "cc": "cpp",
    "cxx": "cpp",
    "cpp": "cpp",
    "c++": "cpp",
    "svg": "xml",
    "xml": "xml",
    "html": "xml",
    "htm": "xml",
    "vue": "xml",
    "xhtml": "xml",
    "plist": "xml",
    "md": "markdown",
    "markdown": "markdown",
    "mdx": "markdown",
    "toml": "ini",
    "ini": "ini",
    "conf": "ini",
    "cfg": "ini",
    "gql": "graphql",
    "graphql": "graphql",
    "json": "json",
    "jsonc": "json",
    "css": "css",
    "scss": "scss",
    "less": "less",
    "go": "go",
    "golang": "go",
    "java": "java",
    "swift": "swift",
    "sql": "sql",
    "pgsql": "pgsql",
    "postgresql": "pgsql",
    "dockerfile": "dockerfile",
    "makefile": "makefile",
    "lua": "lua",
    "php": "php",
    "r": "r",
    "diff": "diff",
    "patch": "diff",
    "m": "objectivec",
    "mm": "objectivec",
    "objc": "objectivec",
    "objectivec": "objectivec",
    "objective-c": "objectivec",
    "dart": "dart",
    "scala": "scala",
    "pl": "perl",
    "perl": "perl",
    "ex": "elixir",
    "exs": "elixir",
    "elixir": "elixir",
    "erl": "erlang",
    "erlang": "erlang",
    "hs": "haskell",
    "haskell": "haskell",
    "clj": "clojure",
    "clojure": "clojure",
    "jl": "julia",
    "julia": "julia",
    "tex": "latex",
    "latex": "latex",
    "proto": "protobuf",
    "protobuf": "protobuf",
    "nix": "nix",
    "awk": "awk",
    "gradle": "gradle",
    "wasm": "wasm",
  ]

  /// 根据文件路径与可选服务端语言返回 highlight.js 语言标识；纯文本或未知类型返回 nil。
  public static func resolve(path: String, serverLanguage: String? = nil) -> String? {
    let normalizedPath = path.replacingOccurrences(of: "\\", with: "/")
    let basename = (normalizedPath.split(separator: "/").last.map(String.init) ?? normalizedPath)
      .lowercased()

    if let exact = exactFilenameMap[basename] {
      return exact
    }
    if basename.hasPrefix("dockerfile.") {
      return "dockerfile"
    }

    if let dot = basename.lastIndex(of: "."), dot != basename.startIndex {
      let ext = String(basename[basename.index(after: dot)...])
      if plainTextExtensions.contains(ext) {
        return nil
      }
      if let mapped = tokenMap[ext] {
        return mapped
      }
    }

    if let serverLanguage {
      return normalizeLanguageToken(serverLanguage)
    }
    return nil
  }

  /// 解析 Markdown 围栏语言字符串（如 "python"、"py"、"tsx"）；mermaid / plain / 空值返回 nil。
  public static func resolveMarkdownFence(_ raw: String?) -> String? {
    guard let raw else { return nil }
    guard let firstToken = raw.split(whereSeparator: { $0.isWhitespace }).first else {
      return nil
    }
    let token = firstToken.lowercased()
    if token.isEmpty || token == "mermaid" || token == "text" || token == "plain" || token == "plaintext" {
      return nil
    }
    return tokenMap[token]
  }

  /// 提取用于代码块顶部展示的语言标签。
  public static func displayLabel(for raw: String?) -> String? {
    guard let raw else { return nil }
    guard let firstToken = raw.split(whereSeparator: { $0.isWhitespace }).first else {
      return nil
    }
    let trimmed = String(firstToken)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static func normalizeLanguageToken(_ raw: String) -> String? {
    let token = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if token.isEmpty || token == "text" || token == "plain" || token == "plaintext" {
      return nil
    }
    return tokenMap[token]
  }
}

public final class CodeSyntaxHighlighter: @unchecked Sendable {
  public static let shared = CodeSyntaxHighlighter()

  public static let maxFileBytes = 200 * 1024
  public static let maxFileLines = 4_000
  public static let maxMarkdownBlockBytes = 32 * 1024
  public static let maxDiffSideBytes = 150 * 1024
  public static let maxDiffRenderLines = 800

  private let engine = Highlight()
  private let cache: NSCache<NSString, NSAttributedString> = {
    let cache = NSCache<NSString, NSAttributedString>()
    cache.countLimit = 32
    cache.totalCostLimit = 8 * 1024 * 1024
    return cache
  }()

  private init() {}

  public static func lineHeight(for fontSize: CGFloat) -> CGFloat {
    ceil(fontSize * 1.45)
  }

  public static func contentDigest(_ code: String) -> String {
    let digest = SHA256.hash(data: Data(code.utf8))
    return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
  }

  public static func exceedsLineLimit(_ code: String, maxLines: Int) -> Bool {
    guard maxLines > 0 else { return true }
    var lines = 1
    for byte in code.utf8 where byte == 0x0A {
      lines += 1
      if lines > maxLines {
        return true
      }
    }
    return false
  }

  public static func makeSourceParagraphStyle(lineHeight: CGFloat) -> NSParagraphStyle {
    let style = NSMutableParagraphStyle()
    style.minimumLineHeight = lineHeight
    style.maximumLineHeight = lineHeight
    style.lineSpacing = 0
    style.paragraphSpacing = 0
    style.paragraphSpacingBefore = 0
    style.lineBreakMode = .byClipping
    return style
  }

  public static func makeBaseSourceAttributedString(
    _ code: String,
    fontSize: CGFloat,
    textColor: UIColor = .label
  ) -> NSMutableAttributedString {
    let lineHeight = Self.lineHeight(for: fontSize)
    let attributes: [NSAttributedString.Key: Any] = [
      .font: UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular),
      .foregroundColor: textColor,
      .paragraphStyle: makeSourceParagraphStyle(lineHeight: lineHeight),
    ]
    return NSMutableAttributedString(string: code, attributes: attributes)
  }

  /// 异步生成等宽字体归一化后的 NSAttributedString；超限、无语言或失败返回 nil（调用方回退纯文本）。
  public func highlightNSAttributed(
    _ code: String,
    language: String,
    colorScheme: ColorScheme,
    fontSize: CGFloat,
    maxBytes: Int = maxFileBytes,
    maxLines: Int = maxFileLines
  ) async -> NSAttributedString? {
    await highlightNormalized(
      code,
      language: language,
      colorScheme: colorScheme,
      fontSize: fontSize,
      maxBytes: maxBytes,
      maxLines: maxLines,
      fixedSourceLayout: true
    )
  }

  /// 异步生成用于 Markdown 代码块的 AttributedString；超限或失败返回 nil。
  public func highlightMarkdown(
    _ code: String,
    language: String,
    colorScheme: ColorScheme,
    fontSize: CGFloat = 13
  ) async -> AttributedString? {
    guard let ns = await highlightNormalized(
      code,
      language: language,
      colorScheme: colorScheme,
      fontSize: fontSize,
      maxBytes: Self.maxMarkdownBlockBytes,
      maxLines: Self.maxFileLines,
      fixedSourceLayout: false
    ) else {
      return nil
    }
    return try? AttributedString(ns, including: \.uiKit)
  }

  /// 异步生成整篇高亮并按换行符安全切片为逐行 AttributedString，用于 DiffView 保持多行语法上下文。
  public func highlightLines(
    _ code: String,
    language: String,
    colorScheme: ColorScheme,
    fontSize: CGFloat
  ) async -> [AttributedString]? {
    guard !code.isEmpty else { return [] }
    guard let ns = await highlightNormalized(
      code,
      language: language,
      colorScheme: colorScheme,
      fontSize: fontSize,
      maxBytes: Self.maxDiffSideBytes,
      maxLines: Self.maxFileLines,
      fixedSourceLayout: false
    ) else {
      return nil
    }
    return Self.splitAttributedByLine(ns)
  }

  private func highlightNormalized(
    _ code: String,
    language: String,
    colorScheme: ColorScheme,
    fontSize: CGFloat,
    maxBytes: Int,
    maxLines: Int,
    fixedSourceLayout: Bool
  ) async -> NSAttributedString? {
    guard !code.isEmpty else { return nil }
    let byteCount = code.utf8.count
    guard byteCount <= maxBytes else { return nil }
    guard !Self.exceedsLineLimit(code, maxLines: maxLines) else { return nil }

    let isDark = colorScheme == .dark
    let layoutTag = fixedSourceLayout ? "src" : "inline"
    let sizeKey = Int((fontSize * 10).rounded())
    let digest = Self.contentDigest(code)
    let cacheKey = "\(layoutTag)|\(isDark ? "d" : "l")|\(language)|\(sizeKey)|\(code.utf16.count)|\(digest)" as NSString

    if let cached = cache.object(forKey: cacheKey) {
      return cached
    }

    let colors: HighlightColors = isDark ? .dark(.github) : .light(.github)
    do {
      let result = try await engine.request(
        code,
        mode: .languageAliasIgnoreIllegal(language),
        colors: colors
      )
      guard !Task.isCancelled else { return nil }
      guard !result.isUndefined else { return nil }

      let rawNS = NSAttributedString(result.attributedText)
      guard rawNS.string == code else { return nil }

      let normalized = Self.normalize(
        rawNS,
        source: code,
        fontSize: fontSize,
        fixedSourceLayout: fixedSourceLayout
      )
      guard let immutable = normalized.copy() as? NSAttributedString else { return nil }
      cache.setObject(immutable, forKey: cacheKey, cost: max(byteCount * 4, 256))
      return immutable
    } catch {
      return nil
    }
  }

  private static func normalize(
    _ raw: NSAttributedString,
    source: String,
    fontSize: CGFloat,
    fixedSourceLayout: Bool
  ) -> NSMutableAttributedString {
    let baseFont = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular)
    let boldFont = UIFont.monospacedSystemFont(ofSize: fontSize, weight: .bold)
    let italicFont = monospacedFont(ofSize: fontSize, traits: .traitItalic, fallback: baseFont)
    let boldItalicFont = monospacedFont(ofSize: fontSize, traits: [.traitBold, .traitItalic], fallback: boldFont)

    let output: NSMutableAttributedString
    if fixedSourceLayout {
      output = makeBaseSourceAttributedString(source, fontSize: fontSize)
    } else {
      output = NSMutableAttributedString(
        string: source,
        attributes: [
          .font: baseFont,
          .foregroundColor: UIColor.label,
        ]
      )
    }

    let fullRange = NSRange(location: 0, length: output.length)
    raw.enumerateAttributes(in: fullRange, options: []) { attrs, range, _ in
      if let color = attrs[.foregroundColor] as? UIColor {
        output.addAttribute(.foregroundColor, value: color, range: range)
      }
      if let rawFont = attrs[.font] as? UIFont {
        let traits = rawFont.fontDescriptor.symbolicTraits
        let isBold = traits.contains(.traitBold)
        let isItalic = traits.contains(.traitItalic)
        if isBold && isItalic {
          output.addAttribute(.font, value: boldItalicFont, range: range)
        } else if isBold {
          output.addAttribute(.font, value: boldFont, range: range)
        } else if isItalic {
          output.addAttribute(.font, value: italicFont, range: range)
        }
      }
      if let underline = attrs[.underlineStyle] {
        output.addAttribute(.underlineStyle, value: underline, range: range)
      }
    }
    return output
  }

  private static func monospacedFont(
    ofSize size: CGFloat,
    traits: UIFontDescriptor.SymbolicTraits,
    fallback: UIFont
  ) -> UIFont {
    let base = UIFont.monospacedSystemFont(ofSize: size, weight: traits.contains(.traitBold) ? .bold : .regular)
    guard let descriptor = base.fontDescriptor.withSymbolicTraits(traits) else {
      return fallback
    }
    return UIFont(descriptor: descriptor, size: size)
  }

  /// 与 DiffBuilder.split 保持一致的按 `\n` 切片语义（先去掉单个末尾 `\n`）。
  private static func splitAttributedByLine(_ attributed: NSAttributedString) -> [AttributedString] {
    let nsString = attributed.string as NSString
    let totalLength = nsString.length
    guard totalLength > 0 else { return [] }

    let newline: unichar = 0x000A
    let effectiveLength =
      nsString.character(at: totalLength - 1) == newline ? totalLength - 1 : totalLength

    var result: [AttributedString] = []
    var lineStart = 0
    var cursor = 0
    while cursor < effectiveLength {
      if nsString.character(at: cursor) == newline {
        let range = NSRange(location: lineStart, length: cursor - lineStart)
        let slice = attributed.attributedSubstring(from: range)
        result.append((try? AttributedString(slice, including: \.uiKit)) ?? AttributedString(slice.string))
        lineStart = cursor + 1
      }
      cursor += 1
    }

    let tailRange = NSRange(location: lineStart, length: effectiveLength - lineStart)
    let tailSlice = attributed.attributedSubstring(from: tailRange)
    result.append((try? AttributedString(tailSlice, including: \.uiKit)) ?? AttributedString(tailSlice.string))
    return result
  }
}
