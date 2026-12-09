import SwiftUI
import UIKit

/// Stable scrolling document container backed by an isolated `UIHostingController`.
/// Prevents parent state churn (e.g. browser chrome or session updates) from rebuilding
/// long Markdown documents and resetting scroll position or tables, while refreshing
/// `Coordinator.linkHandler` on every SwiftUI update so taps always invoke the latest handler.
public struct MarkdownStableDocumentView: View {
  @Environment(\.markdownLinkHandler) private var environmentLinkHandler
  @Environment(\.markdownPalette) private var palette
  @Environment(\.markdownOverlayMask) private var overlayMask

  private let content: String
  private let density: MarkdownDensity
  private let preserveYAMLFrontMatter: Bool
  private let preserveSingleLineBreaks: Bool
  private let remoteImagePolicy: MarkdownRemoteImagePolicy
  private let contentPadding: EdgeInsets
  private let onOpenLink: MarkdownLinkHandler?

  public init(
    content: String,
    density: MarkdownDensity = .document,
    preserveYAMLFrontMatter: Bool = true,
    preserveSingleLineBreaks: Bool = false,
    remoteImagePolicy: MarkdownRemoteImagePolicy = .blocked,
    contentPadding: EdgeInsets = EdgeInsets(top: 16, leading: 16, bottom: 16, trailing: 16),
    onOpenLink: MarkdownLinkHandler? = nil
  ) {
    self.content = content
    self.density = density
    self.preserveYAMLFrontMatter = preserveYAMLFrontMatter
    self.preserveSingleLineBreaks = preserveSingleLineBreaks
    self.remoteImagePolicy = remoteImagePolicy
    self.contentPadding = contentPadding
    self.onOpenLink = onOpenLink
  }

  public var body: some View {
    MarkdownStableDocumentRepresentable(
      snapshot: Snapshot(
        content: content,
        density: density,
        preserveYAMLFrontMatter: preserveYAMLFrontMatter,
        preserveSingleLineBreaks: preserveSingleLineBreaks,
        remoteImagePolicy: remoteImagePolicy,
        contentPadding: contentPadding,
        palette: palette
      ),
      linkHandler: onOpenLink ?? environmentLinkHandler,
      overlayMask: overlayMask
    )
  }

  fileprivate struct Snapshot: Equatable {
    let content: String
    let density: MarkdownDensity
    let preserveYAMLFrontMatter: Bool
    let preserveSingleLineBreaks: Bool
    let remoteImagePolicy: MarkdownRemoteImagePolicy
    let contentPadding: EdgeInsets
    let palette: MarkdownPalette
  }
}

private struct MarkdownStableDocumentRepresentable: UIViewControllerRepresentable {
  let snapshot: MarkdownStableDocumentView.Snapshot
  let linkHandler: MarkdownLinkHandler?
  let overlayMask: MarkdownOverlayMask?

  func makeCoordinator() -> Coordinator {
    Coordinator(snapshot: snapshot, linkHandler: linkHandler, overlayMask: overlayMask)
  }

  func makeUIViewController(context: Context) -> UIHostingController<Document> {
    let controller = UIHostingController(rootView: makeDocument(context.coordinator))
    controller.view.backgroundColor = .clear
    return controller
  }

  func updateUIViewController(_ controller: UIHostingController<Document>, context: Context) {
    // Always refresh dynamic closures without replacing the hosting root when content is unchanged.
    context.coordinator.linkHandler = linkHandler
    context.coordinator.overlayMask = overlayMask
    guard context.coordinator.snapshot != snapshot else { return }
    context.coordinator.snapshot = snapshot
    controller.rootView = makeDocument(context.coordinator)
  }

  private func makeDocument(_ coordinator: Coordinator) -> Document {
    Document(
      snapshot: snapshot,
      handleLink: { target in
        coordinator.linkHandler?(target) ?? .discarded
      },
      applyMask: { view in
        if let mask = coordinator.overlayMask {
          return mask(view)
        }
        return view
      }
    )
  }

  final class Coordinator {
    var snapshot: MarkdownStableDocumentView.Snapshot
    var linkHandler: MarkdownLinkHandler?
    var overlayMask: MarkdownOverlayMask?

    init(
      snapshot: MarkdownStableDocumentView.Snapshot,
      linkHandler: MarkdownLinkHandler?,
      overlayMask: MarkdownOverlayMask?
    ) {
      self.snapshot = snapshot
      self.linkHandler = linkHandler
      self.overlayMask = overlayMask
    }
  }

  struct Document: View {
    let snapshot: MarkdownStableDocumentView.Snapshot
    let handleLink: MarkdownLinkHandler
    let applyMask: MarkdownOverlayMask

    var body: some View {
      ScrollView {
        RunweaveMarkdownView(
          snapshot.content,
          density: snapshot.density,
          preserveYAMLFrontMatter: snapshot.preserveYAMLFrontMatter,
          preserveSingleLineBreaks: snapshot.preserveSingleLineBreaks,
          remoteImagePolicy: snapshot.remoteImagePolicy,
          onOpenLink: handleLink
        )
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(snapshot.contentPadding)
      }
      .environment(\.markdownPalette, snapshot.palette)
      .environment(\.markdownOverlayMask, applyMask)
      .environment(\.markdownLinkHandler, handleLink)
    }
  }
}
