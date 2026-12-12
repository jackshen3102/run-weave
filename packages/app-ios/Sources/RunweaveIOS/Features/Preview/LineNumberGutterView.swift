import UIKit

final class LineNumberGutterView: UIView {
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
