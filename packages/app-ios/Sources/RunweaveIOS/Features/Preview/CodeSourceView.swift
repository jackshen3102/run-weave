import RunweaveMarkdown
import SwiftUI
import UIKit

struct CodeSourceView: View {
  @Environment(\.colorScheme) private var colorScheme
  let content: String
  let path: String
  var serverLanguage: String? = nil
  var targetLine: Int? = nil
  var targetColumn: Int? = nil

  private let fontSize: CGFloat = 13

  @State private var highlighted: NSAttributedString?
  @State private var highlightedKey: HighlightTaskKey?
  @State private var jumpRevision = 0

  private struct HighlightTaskKey: Equatable {
    let content: String
    let path: String
    let serverLanguage: String?
    let colorScheme: ColorScheme
  }

  private var currentKey: HighlightTaskKey {
    HighlightTaskKey(
      content: content,
      path: path,
      serverLanguage: serverLanguage,
      colorScheme: colorScheme
    )
  }

  private var activeHighlighted: NSAttributedString? {
    highlightedKey == currentKey ? highlighted : nil
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let targetLine {
        Button {
          jumpRevision += 1
        } label: {
          Label("第 \(targetLine) 行 · 第 \(targetColumn ?? 1) 列", systemImage: "scope")
            .font(.caption)
            .foregroundColor(.accentColor)
            .padding(.horizontal)
            .padding(.vertical, 5)
        }
        .buttonStyle(.plain)
        .accessibilityHint("点击重新定位到目标行列")
        .accessibilityIdentifier("preview-file-location")
      }
      CodeSourceRepresentable(
        content: content,
        highlighted: activeHighlighted,
        colorScheme: colorScheme,
        fontSize: fontSize,
        targetLine: targetLine,
        targetColumn: targetColumn,
        jumpRevision: jumpRevision
      )
    }
    .task(id: currentKey) {
      let key = currentKey
      guard let language = CodeLanguageResolver.resolve(path: key.path, serverLanguage: key.serverLanguage) else {
        highlighted = nil
        highlightedKey = key
        return
      }
      let result = await CodeSyntaxHighlighter.shared.highlightNSAttributed(
        key.content,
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

private struct CodeSourceRepresentable: UIViewRepresentable {
  let content: String
  let highlighted: NSAttributedString?
  let colorScheme: ColorScheme
  let fontSize: CGFloat
  let targetLine: Int?
  let targetColumn: Int?
  let jumpRevision: Int

  func makeUIView(context: Context) -> CodeSourceContainerView {
    CodeSourceContainerView(fontSize: fontSize)
  }

  func updateUIView(_ container: CodeSourceContainerView, context: Context) {
    container.apply(
      content: content,
      highlighted: highlighted,
      colorScheme: colorScheme,
      targetLine: targetLine,
      targetColumn: targetColumn,
      jumpRevision: jumpRevision
    )
  }
}

private final class CodeSourceContainerView: UIView, UITextViewDelegate {
  private let fontSize: CGFloat
  private let lineHeight: CGFloat
  private let codeFont: UIFont
  private let gutterFont: UIFont
  private let topInset: CGFloat = 12
  private let bottomInset: CGFloat = 24
  private let maxHorizontalTextWidth: CGFloat = 8_192

  private let gutterView: LineNumberGutterView
  private let separatorView = UIView()
  private let horizontalScrollView = UIScrollView()
  private let textView: NonWrappingCodeTextView

  private var lastContent: String?
  private var lastHighlightedID: ObjectIdentifier?
  private var lastColorScheme: ColorScheme?
  private var lastTargetLine: Int?
  private var lastTargetColumn: Int?
  private var lastJumpRevision = 0

  private var pendingScrollLine: Int?
  private var pendingScrollColumn: Int?
  private var pendingRendered: NSAttributedString?
  private var gutterWidth: CGFloat = 44

  init(fontSize: CGFloat) {
    self.fontSize = fontSize
    self.lineHeight = CodeSyntaxHighlighter.lineHeight(for: fontSize)
    self.codeFont = .monospacedSystemFont(ofSize: fontSize, weight: .regular)
    self.gutterFont = .monospacedSystemFont(ofSize: max(10, fontSize - 2), weight: .regular)
    self.gutterView = LineNumberGutterView(
      lineHeight: lineHeight,
      topInset: topInset,
      codeFont: codeFont,
      gutterFont: gutterFont
    )
    if #available(iOS 16.0, *) {
      self.textView = NonWrappingCodeTextView(usingTextLayoutManager: false)
    } else {
      self.textView = NonWrappingCodeTextView()
    }
    super.init(frame: .zero)

    backgroundColor = .systemBackground
    separatorView.backgroundColor = .separator

    horizontalScrollView.backgroundColor = .systemBackground
    horizontalScrollView.alwaysBounceHorizontal = false
    horizontalScrollView.alwaysBounceVertical = false
    horizontalScrollView.showsHorizontalScrollIndicator = true
    horizontalScrollView.showsVerticalScrollIndicator = false
    horizontalScrollView.isDirectionalLockEnabled = true
    horizontalScrollView.delegate = self

    textView.isEditable = false
    textView.isSelectable = true
    textView.isScrollEnabled = true
    textView.alwaysBounceVertical = true
    textView.alwaysBounceHorizontal = false
    textView.showsHorizontalScrollIndicator = false
    textView.isDirectionalLockEnabled = true
    textView.backgroundColor = .systemBackground
    textView.textColor = .label
    textView.textContainerInset = UIEdgeInsets(top: topInset, left: 10, bottom: bottomInset, right: 16)
    textView.textContainer.lineFragmentPadding = 0
    textView.textContainer.widthTracksTextView = false
    textView.textContainer.lineBreakMode = .byClipping
    textView.layoutManager.allowsNonContiguousLayout = true
    textView.accessibilityIdentifier = "preview-file-source"
    textView.delegate = self

    addSubview(gutterView)
    addSubview(separatorView)
    addSubview(horizontalScrollView)
    horizontalScrollView.addSubview(textView)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let separatorWidth = 1.0 / max(1.0, window?.screen.scale ?? UIScreen.main.scale)
    gutterView.frame = CGRect(x: 0, y: 0, width: gutterWidth, height: bounds.height)
    separatorView.frame = CGRect(x: gutterWidth, y: 0, width: separatorWidth, height: bounds.height)
    let textX = gutterWidth + separatorWidth
    let viewportWidth = max(0, bounds.width - textX)
    horizontalScrollView.frame = CGRect(x: textX, y: 0, width: viewportWidth, height: bounds.height)

    let horizontalInsets = textView.textContainerInset.left + textView.textContainerInset.right
    let desiredOuterWidth = min(maxHorizontalTextWidth, textView.desiredContentWidth + horizontalInsets)
    let contentWidth = max(viewportWidth, desiredOuterWidth)
    textView.frame = CGRect(x: 0, y: 0, width: contentWidth, height: bounds.height)
    horizontalScrollView.contentSize = CGSize(width: contentWidth, height: bounds.height)
    updateVerticalScrollIndicatorPosition()
    gutterView.scrollOffsetY = textView.contentOffset.y

    if let scrollLine = pendingScrollLine, textView.bounds.height > 0 {
      let scrollCol = pendingScrollColumn
      pendingScrollLine = nil
      pendingScrollColumn = nil
      scrollToLocation(line: scrollLine, column: scrollCol)
    }
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    if scrollView === textView {
      gutterView.scrollOffsetY = scrollView.contentOffset.y
    } else if scrollView === horizontalScrollView {
      updateVerticalScrollIndicatorPosition()
    }
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    applyPendingRenderedIfSafe()
  }

  func textViewDidEndEditing(_ textView: UITextView) {
    applyPendingRenderedIfSafe()
  }

  private func applyPendingRenderedIfSafe() {
    guard let pending = pendingRendered, textView.selectedRange.length == 0 else { return }
    pendingRendered = nil
    let savedOffsetY = textView.contentOffset.y
    let savedOffsetX = horizontalScrollView.contentOffset.x
    textView.attributedText = pending
    textView.updateTextContainerWidthIfNeeded()
    let maxOffsetY = max(
      -textView.adjustedContentInset.top,
      textView.contentSize.height - textView.bounds.height + textView.adjustedContentInset.bottom
    )
    let maxOffsetX = max(0, horizontalScrollView.contentSize.width - horizontalScrollView.bounds.width)
    textView.setContentOffset(
      CGPoint(x: 0, y: min(max(-textView.adjustedContentInset.top, savedOffsetY), maxOffsetY)),
      animated: false
    )
    horizontalScrollView.setContentOffset(
      CGPoint(x: min(max(0, savedOffsetX), maxOffsetX), y: 0),
      animated: false
    )
    gutterView.scrollOffsetY = textView.contentOffset.y
    updateVerticalScrollIndicatorPosition()
  }

  private func updateVerticalScrollIndicatorPosition() {
    let rightOffset = max(
      0,
      textView.frame.width - horizontalScrollView.bounds.width - horizontalScrollView.contentOffset.x
    )
    textView.verticalScrollIndicatorInsets.right = rightOffset
  }

  func apply(
    content: String,
    highlighted: NSAttributedString?,
    colorScheme: ColorScheme,
    targetLine: Int?,
    targetColumn: Int?,
    jumpRevision: Int
  ) {
    let highlightedID = highlighted.map(ObjectIdentifier.init)
    let contentChanged = lastContent != content
    let targetChanged = lastTargetLine != targetLine || lastTargetColumn != targetColumn
    let jumpRequested = lastJumpRevision != jumpRevision
    let highlightChanged = lastHighlightedID != highlightedID
    let schemeChanged = lastColorScheme != colorScheme

    guard contentChanged || targetChanged || jumpRequested || highlightChanged || schemeChanged else { return }

    lastContent = content
    lastHighlightedID = highlightedID
    lastColorScheme = colorScheme
    lastTargetLine = targetLine
    lastTargetColumn = targetColumn
    lastJumpRevision = jumpRevision

    let metrics: SourceMetrics
    if contentChanged {
      metrics = Self.measureContent(content, font: codeFont)
      gutterView.lineCount = metrics.displayLineCount
      gutterWidth = Self.computeGutterWidth(lineCount: metrics.displayLineCount, font: gutterFont)
      textView.desiredContentWidth = metrics.maxLineWidth
      setNeedsLayout()
    } else {
      metrics = SourceMetrics(displayLineCount: gutterView.lineCount, maxLineWidth: textView.desiredContentWidth)
    }

    gutterView.highlightedLine = targetLine
    gutterView.setNeedsDisplay()

    let rendered: NSMutableAttributedString
    if let highlighted, highlighted.string == content {
      rendered = NSMutableAttributedString(attributedString: highlighted)
    } else {
      rendered = CodeSyntaxHighlighter.makeBaseSourceAttributedString(content, fontSize: fontSize)
    }

    let selectionRange = applyTargetHighlight(
      to: rendered,
      content: content,
      targetLine: targetLine,
      targetColumn: targetColumn
    )

    let preserveOffset = !contentChanged && !targetChanged && !jumpRequested
    if preserveOffset && textView.isFirstResponder && textView.selectedRange.length > 0 {
      pendingRendered = rendered
      _ = metrics
      return
    }
    pendingRendered = nil

    let savedOffsetY = textView.contentOffset.y
    let savedOffsetX = horizontalScrollView.contentOffset.x
    let savedSelection = textView.selectedRange

    textView.attributedText = rendered
    if contentChanged {
      setNeedsLayout()
      layoutIfNeeded()
    }
    textView.updateTextContainerWidthIfNeeded()

    if let selectionRange, contentChanged || targetChanged || jumpRequested {
      textView.selectedRange = selectionRange
      if let targetLine {
        if textView.bounds.height > 0 {
          scrollToLocation(line: targetLine, column: targetColumn)
        } else {
          pendingScrollLine = targetLine
          pendingScrollColumn = targetColumn
        }
      } else {
        horizontalScrollView.setContentOffset(.zero, animated: false)
      }
    } else if preserveOffset {
      if savedSelection.location + savedSelection.length <= rendered.length {
        textView.selectedRange = savedSelection
      }
      let maxOffsetY = max(
        -textView.adjustedContentInset.top,
        textView.contentSize.height - textView.bounds.height + textView.adjustedContentInset.bottom
      )
      let maxOffsetX = max(
        0,
        horizontalScrollView.contentSize.width - horizontalScrollView.bounds.width
      )
      let clampedY = min(max(-textView.adjustedContentInset.top, savedOffsetY), maxOffsetY)
      let clampedX = min(max(0, savedOffsetX), maxOffsetX)
      textView.setContentOffset(CGPoint(x: 0, y: clampedY), animated: false)
      horizontalScrollView.setContentOffset(CGPoint(x: clampedX, y: 0), animated: false)
    } else if contentChanged {
      textView.setContentOffset(.zero, animated: false)
      horizontalScrollView.setContentOffset(.zero, animated: false)
    }

    gutterView.scrollOffsetY = textView.contentOffset.y
    updateVerticalScrollIndicatorPosition()
    _ = metrics
  }

  private func scrollToLocation(line: Int, column: Int?) {
    let index = max(0, min(line - 1, max(0, gutterView.lineCount - 1)))
    let targetY = topInset + CGFloat(index) * lineHeight
    let minY = -textView.adjustedContentInset.top
    let maxY = max(
      minY,
      topInset + CGFloat(gutterView.lineCount) * lineHeight + bottomInset - textView.bounds.height
        + textView.adjustedContentInset.bottom
    )
    let centeredY = min(max(minY, targetY - textView.bounds.height * 0.3), maxY)
    textView.setContentOffset(CGPoint(x: 0, y: centeredY), animated: false)
    gutterView.scrollOffsetY = textView.contentOffset.y

    let col = max(1, column ?? 1)
    let maxX = max(0, horizontalScrollView.contentSize.width - horizontalScrollView.bounds.width)
    if col > 1, maxX > 0, let content = lastContent {
      let prefixWidth = measureColumnOffsetX(in: content, lineIndex: index, column: col)
      let desiredX = prefixWidth + textView.textContainerInset.left - horizontalScrollView.bounds.width * 0.25
      let clampedX = min(max(0, desiredX), maxX)
      horizontalScrollView.setContentOffset(CGPoint(x: clampedX, y: 0), animated: false)
    } else {
      horizontalScrollView.setContentOffset(.zero, animated: false)
    }
    updateVerticalScrollIndicatorPosition()
  }

  private func measureColumnOffsetX(in content: String, lineIndex: Int, column: Int) -> CGFloat {
    let nsString = content as NSString
    let totalLength = nsString.length
    var currentLine = 0
    var lineStart = 0
    var cursor = 0
    let newline: unichar = 0x000A
    while cursor < totalLength && currentLine < lineIndex {
      if nsString.character(at: cursor) == newline {
        currentLine += 1
        lineStart = cursor + 1
      }
      cursor += 1
    }
    var lineEnd = lineStart
    while lineEnd < totalLength && nsString.character(at: lineEnd) != newline {
      lineEnd += 1
    }
    let charCount = min(max(0, column - 1), lineEnd - lineStart)
    guard charCount > 0 else { return 0 }
    let prefix = nsString.substring(with: NSRange(location: lineStart, length: charCount)) as NSString
    return prefix.size(withAttributes: [.font: codeFont]).width
  }

  private func applyTargetHighlight(
    to attributed: NSMutableAttributedString,
    content: String,
    targetLine: Int?,
    targetColumn: Int?
  ) -> NSRange? {
    guard let targetLine else { return nil }
    let nsString = content as NSString
    let totalLength = nsString.length
    guard totalLength > 0 else { return nil }

    let clampedLine = max(1, targetLine)
    var currentLine = 1
    var lineStart = 0
    var cursor = 0
    let newline: unichar = 0x000A

    while cursor < totalLength && currentLine < clampedLine {
      if nsString.character(at: cursor) == newline {
        currentLine += 1
        lineStart = cursor + 1
      }
      cursor += 1
    }

    if currentLine < clampedLine {
      // Target line past end of file: clamp to last line.
      var lastStart = totalLength
      while lastStart > 0 && nsString.character(at: lastStart - 1) == newline {
        lastStart -= 1
      }
      while lastStart > 0 && nsString.character(at: lastStart - 1) != newline {
        lastStart -= 1
      }
      lineStart = lastStart
    }

    var lineEnd = lineStart
    while lineEnd < totalLength && nsString.character(at: lineEnd) != newline {
      lineEnd += 1
    }

    let lineLength = lineEnd - lineStart
    if lineLength > 0 {
      attributed.addAttribute(
        .backgroundColor,
        value: UIColor.systemYellow.withAlphaComponent(0.14),
        range: NSRange(location: lineStart, length: lineLength)
      )
    }

    let col = max(1, targetColumn ?? 1)
    let colOffset = min(col - 1, lineLength)
    let charRange = NSRange(location: lineStart + colOffset, length: colOffset < lineLength ? 1 : 0)
    if charRange.length > 0 {
      attributed.addAttribute(
        .backgroundColor,
        value: UIColor.systemYellow.withAlphaComponent(0.42),
        range: charRange
      )
    }
    return charRange
  }

  private struct SourceMetrics {
    let displayLineCount: Int
    let maxLineWidth: CGFloat
  }

  private static func measureContent(_ content: String, font: UIFont) -> SourceMetrics {
    guard !content.isEmpty else {
      return SourceMetrics(displayLineCount: 1, maxLineWidth: 0)
    }

    let rawLines = content.components(separatedBy: "\n")
    let displayLineCount: Int
    if content.hasSuffix("\n") {
      displayLineCount = max(1, rawLines.count - 1)
    } else {
      displayLineCount = max(1, rawLines.count)
    }

    // Track up to 3 widest candidate lines by estimated display columns (O(N), handles CJK & tabs).
    var candidates: [(score: Int, text: String)] = []
    for line in rawLines where !line.isEmpty {
      var score = 0
      for scalar in line.unicodeScalars {
        if scalar.value == 0x09 {
          score += 4
        } else if scalar.value > 0x7F {
          score += 2
        } else {
          score += 1
        }
      }
      if candidates.count < 3 {
        candidates.append((score, line))
        candidates.sort { $0.score > $1.score }
      } else if let minScore = candidates.last?.score, score > minScore {
        candidates[candidates.count - 1] = (score, line)
        candidates.sort { $0.score > $1.score }
      }
    }

    var maxWidth: CGFloat = 0
    let attrs: [NSAttributedString.Key: Any] = [.font: font]
    for candidate in candidates {
      let measured = (candidate.text as NSString).size(withAttributes: attrs).width
      if measured > maxWidth {
        maxWidth = measured
      }
    }

    return SourceMetrics(displayLineCount: displayLineCount, maxLineWidth: ceil(maxWidth) + 24)
  }

  private static func computeGutterWidth(lineCount: Int, font: UIFont) -> CGFloat {
    let digits = max(3, String(max(1, lineCount)).count)
    let sample = String(repeating: "8", count: digits) as NSString
    let textWidth = sample.size(withAttributes: [.font: font]).width
    return ceil(textWidth) + 16
  }
}

private final class NonWrappingCodeTextView: UITextView {
  var desiredContentWidth: CGFloat = 0 {
    didSet {
      updateTextContainerWidthIfNeeded()
    }
  }

  override func layoutSubviews() {
    updateTextContainerWidthIfNeeded()
    super.layoutSubviews()
  }

  func updateTextContainerWidthIfNeeded() {
    let available = max(1, bounds.width - textContainerInset.left - textContainerInset.right)
    let targetWidth = max(available, desiredContentWidth)
    if abs(textContainer.size.width - targetWidth) > 0.5 {
      textContainer.size = CGSize(width: targetWidth, height: .greatestFiniteMagnitude)
    }
  }
}

private final class LineNumberGutterView: UIView {
  var lineCount: Int = 1 {
    didSet { setNeedsDisplay() }
  }
  var highlightedLine: Int? {
    didSet { setNeedsDisplay() }
  }
  var scrollOffsetY: CGFloat = 0 {
    didSet {
      if abs(oldValue - scrollOffsetY) > 0.25 {
        setNeedsDisplay()
      }
    }
  }

  private let lineHeight: CGFloat
  private let topInset: CGFloat
  private let codeFont: UIFont
  private let gutterFont: UIFont
  private let rightAlignedStyle: NSParagraphStyle = {
    let style = NSMutableParagraphStyle()
    style.alignment = .right
    style.lineBreakMode = .byClipping
    return style
  }()

  init(lineHeight: CGFloat, topInset: CGFloat, codeFont: UIFont, gutterFont: UIFont) {
    self.lineHeight = lineHeight
    self.topInset = topInset
    self.codeFont = codeFont
    self.gutterFont = gutterFont
    super.init(frame: .zero)
    isOpaque = false
    isUserInteractionEnabled = false
    contentMode = .redraw
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func draw(_ rect: CGRect) {
    guard let context = UIGraphicsGetCurrentContext() else { return }
    UIColor.secondarySystemBackground.withAlphaComponent(0.45).setFill()
    context.fill(rect)

    guard lineCount > 0, lineHeight > 0 else { return }

    let minContentY = rect.minY + scrollOffsetY - topInset
    let maxContentY = rect.maxY + scrollOffsetY - topInset
    let firstLine = max(0, Int(floor(minContentY / lineHeight)) - 1)
    let lastLine = min(lineCount - 1, Int(ceil(maxContentY / lineHeight)) + 1)
    guard firstLine <= lastLine else { return }

    let normalAttrs: [NSAttributedString.Key: Any] = [
      .font: gutterFont,
      .foregroundColor: UIColor.secondaryLabel,
      .paragraphStyle: rightAlignedStyle,
    ]
    let activeAttrs: [NSAttributedString.Key: Any] = [
      .font: UIFont.monospacedSystemFont(ofSize: gutterFont.pointSize, weight: .semibold),
      .foregroundColor: UIColor.label,
      .paragraphStyle: rightAlignedStyle,
    ]
    let baselineOffset = lineHeight + codeFont.descender - gutterFont.ascender

    for index in firstLine...lastLine {
      let lineNumber = index + 1
      let rowY = topInset + CGFloat(index) * lineHeight - scrollOffsetY
      let isActive = highlightedLine == lineNumber
      if isActive {
        UIColor.systemYellow.withAlphaComponent(0.18).setFill()
        context.fill(CGRect(x: 0, y: rowY, width: bounds.width, height: lineHeight))
      }
      let label = "\(lineNumber)" as NSString
      let drawRect = CGRect(
        x: 4,
        y: rowY + baselineOffset,
        width: max(0, bounds.width - 12),
        height: gutterFont.lineHeight + 2
      )
      label.draw(in: drawRect, withAttributes: isActive ? activeAttrs : normalAttrs)
    }
  }
}
