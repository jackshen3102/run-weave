import Clarity
import PDFKit
import SwiftUI
import UIKit

/// Read-only system PDFKit preview; masks document content in Clarity and blocks non-HTTP(S) links.
struct PdfPreview: UIViewRepresentable {
  let document: PDFDocument

  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIView(context: Context) -> PDFView {
    let pdfView = PDFView()
    ClaritySDK.maskView(pdfView)
    pdfView.autoScales = true
    pdfView.displayMode = .singlePageContinuous
    pdfView.displayDirection = .vertical
    pdfView.displaysPageBreaks = true
    pdfView.backgroundColor = .secondarySystemBackground
    pdfView.delegate = context.coordinator
    pdfView.accessibilityIdentifier = "file-pdf-view"
    Self.enforceReadOnlyAnnotations(in: document)
    pdfView.document = document
    return pdfView
  }

  func updateUIView(_ pdfView: PDFView, context: Context) {
    if pdfView.document !== document {
      Self.enforceReadOnlyAnnotations(in: document)
      pdfView.document = document
      pdfView.autoScales = true
    }
  }

  static func dismantleUIView(_ pdfView: PDFView, coordinator: Coordinator) {
    pdfView.document = nil
    pdfView.delegate = nil
  }

  private static func enforceReadOnlyAnnotations(in document: PDFDocument) {
    for index in 0..<document.pageCount {
      guard let page = document.page(at: index) else { continue }
      for annotation in page.annotations {
        annotation.isReadOnly = true
      }
    }
  }

  final class Coordinator: NSObject, PDFViewDelegate {
    func pdfViewWillClick(onLink sender: PDFView, with url: URL) {
      guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
        return
      }
      UIApplication.shared.open(url)
    }
  }
}
