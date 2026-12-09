import RunweaveMarkdown
import SwiftUI

struct MarkdownPreview: View {
  @ObservedObject var session: AppSession
  let projectID: String
  let path: String
  let content: String

  var body: some View {
    MarkdownStableDocumentView(
      content: content,
      density: .document,
      preserveYAMLFrontMatter: true
    )
    .modifier(RunweaveMarkdownBrowserHost(
      session: session,
      returnLabel: "返回文档",
      showResumeBar: true,
      resumeAccessibilityIdentifier: "preview-browser-resume"
    ))
  }
}
