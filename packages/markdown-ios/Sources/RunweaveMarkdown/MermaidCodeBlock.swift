import MermaidKit
import SwiftUI
import UIKit

/// Bundled Mermaid renderer that keeps diagrams available offline without host SDK coupling.
struct MermaidCodeBlock: View {
  let source: String
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.markdownPalette) private var palette
  @Environment(\.markdownOverlayMask) private var overlayMask
  @State private var failed = false
  @State private var showSource = false
  @State private var expanded = false
  @State private var copied = false
  @State private var copyResetTask: Task<Void, Never>?

  private var configuration: MermaidConfiguration {
    MermaidConfiguration(
      theme: colorScheme == .dark ? .dark : .default,
      securityLevel: .strict,
      source: .bundledDefault
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        Text("流程图")
          .font(.caption)
          .foregroundColor(palette.secondaryText)
        Spacer()
        Button {
          copySource()
        } label: {
          Label(copied ? "已复制源码" : "复制源码", systemImage: copied ? "checkmark" : "doc.on.doc")
        }
        .font(.caption)
        .buttonStyle(.borderless)
        .foregroundColor(copied ? palette.link : palette.secondaryText)
        .accessibilityIdentifier("mermaid-copy-source")
        if !failed {
          Button { expanded = true } label: {
            Label("放大", systemImage: "arrow.up.left.and.arrow.down.right")
          }
          .font(.caption)
          .buttonStyle(.borderless)
          .accessibilityIdentifier("mermaid-expand")
        }
      }
      if failed {
        Text("流程图暂时无法渲染，原文已保留。")
          .font(.caption)
          .foregroundColor(palette.secondaryText)
      } else {
        MermaidView(source, configuration: configuration, onError: { _ in
          failed = true
          showSource = true
        })
        .accessibilityIdentifier("mermaid-diagram")
      }
      DisclosureGroup("查看源码", isExpanded: $showSource) {
        ScrollView(.horizontal) {
          Text(verbatim: source)
            .font(.system(.caption, design: .monospaced))
            .foregroundColor(palette.text)
            .textSelection(.enabled)
            .fixedSize(horizontal: true, vertical: true)
            .padding(.vertical, 8)
        }
      }
      .font(.caption)
    }
    .padding(12)
    .background(palette.codeBackground)
    .clipShape(RoundedRectangle(cornerRadius: 8))
    .overlay(
      RoundedRectangle(cornerRadius: 8)
        .stroke(palette.tableBorder.opacity(0.65), lineWidth: 0.5)
    )
    .fullScreenCover(isPresented: $expanded) {
      NavigationView {
        MermaidView(source, configuration: configuration, interaction: .panZoom)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(Color(uiColor: .systemBackground))
          .navigationTitle("流程图")
          .navigationBarTitleDisplayMode(.inline)
          .toolbar {
            ToolbarItem(placement: .cancellationAction) {
              Button("完成") { expanded = false }
            }
          }
      }
      .navigationViewStyle(.stack)
      .applyMarkdownOverlayMask(overlayMask)
    }
    .onDisappear {
      copyResetTask?.cancel()
      copyResetTask = nil
    }
  }

  private func copySource() {
    UIPasteboard.general.string = source
    copied = true
    copyResetTask?.cancel()
    copyResetTask = Task { @MainActor in
      do { try await Task.sleep(nanoseconds: 1_500_000_000) } catch { return }
      copied = false
    }
  }
}
