import Clarity
import SwiftUI

struct ComposerAttachments: View {
  let drafts: TerminalAttachmentDrafts
  @ObservedObject private var record: TerminalAttachmentDrafts.Record
  @ObservedObject var session: AppSession
  let terminalID: String
  @State private var preview: TerminalDraftAttachment?

  init(drafts: TerminalAttachmentDrafts, session: AppSession, terminalID: String) {
    self.drafts = drafts; self.session = session; self.terminalID = terminalID
    record = drafts.record(terminalID)
  }

  var body: some View {
    let attachments = record.attachments
    if !attachments.isEmpty {
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(alignment: .top, spacing: 8) {
          ForEach(Array(attachments.enumerated()), id: \.element.id) { index, image in
            tile(image, number: index + 1).clarityMask()
          }
        }.padding(.vertical, 8).padding(.trailing, 8)
      }
      .sheet(item: $preview) { image in
        NavigationView {
          if let thumbnail = image.preview {
            ImagePreview(image: thumbnail)
              .navigationTitle("图片预览").navigationBarTitleDisplayMode(.inline)
              .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                  Button("完成") { preview = nil }
                }
              }
          }
        }.navigationViewStyle(.stack)
      }
    }
  }

  private func tile(_ image: TerminalDraftAttachment, number: Int) -> some View {
    VStack(spacing: 4) {
      ZStack(alignment: .topTrailing) {
        let content = Group {
          if let thumbnail = image.preview {
            Image(uiImage: thumbnail).resizable().scaledToFill()
          } else {
            Image(systemName: "doc.fill").font(.system(size: 32))
              .frame(maxWidth: .infinity, maxHeight: .infinity)
              .background(TerminalAppearance.panel)
          }
        }
        .frame(width: 80, height: 80).clipped()
        .overlay(alignment: .bottom) {
          if image.path == nil && image.failure == nil {
            HStack(spacing: 4) {
              ProgressView().controlSize(.mini).tint(.white)
              Text("上传中").font(.caption2)
            }.foregroundColor(.white).frame(maxWidth: .infinity).padding(.vertical, 4)
              .background(.black.opacity(0.65))
          } else if let failure = image.failure {
            Button {
              drafts.upload(image.id, terminalID: terminalID, session: session)
            } label: {
              HStack(spacing: 3) {
                Image(systemName: "arrow.clockwise").font(.system(size: 10, weight: .bold))
                Text("重试").font(.caption2.weight(.semibold))
              }
              .foregroundColor(.white)
              .frame(maxWidth: .infinity).padding(.vertical, 5)
              .background(Color.red.opacity(0.88))
            }
            .buttonStyle(.plain)
            .disabled(!session.canWrite)
            .accessibilityLabel(image.fileName.map { "重试文件 \($0)" } ?? "重试图片 \(number)")
            .accessibilityHint(failure)
          }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .overlay {
          if image.failure != nil {
            RoundedRectangle(cornerRadius: 12).strokeBorder(Color.red.opacity(0.8), lineWidth: 1.5)
          }
        }

        if image.preview != nil {
          Button { preview = image } label: { content.contentShape(Rectangle()) }
            .buttonStyle(.plain)
            .accessibilityLabel(image.fileName.map { "文件 \($0)" } ?? "预览图片 \(number)")
            .accessibilityValue(image.path != nil ? "已上传" : (image.failure == nil ? "上传中" : "上传失败"))
        } else {
          content
            .accessibilityElement(children: .combine)
            .accessibilityLabel(image.fileName.map { "文件 \($0)" } ?? "附件 \(number)")
            .accessibilityValue(image.path != nil ? "已上传" : (image.failure == nil ? "上传中" : "上传失败"))
        }

        Button {
          drafts.remove([image.id], terminalID: terminalID)
        } label: {
          Image(systemName: "xmark.circle.fill").font(.system(size: 20))
            .symbolRenderingMode(.palette).foregroundStyle(.white, .black.opacity(0.85))
            .frame(width: 28, height: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .offset(x: 8, y: -8)
        .accessibilityLabel(image.fileName.map { "移除文件 \($0)" } ?? "移除图片 \(number)")
      }
      .padding(.top, 4).padding(.trailing, 4)

      if let fileName = image.fileName {
        Text(fileName).font(.caption2).lineLimit(2).frame(width: 88)
      }
      if let failure = image.failure {
        Text(failure).font(.caption2).foregroundColor(.red).lineLimit(2).frame(width: 88)
      }
    }
  }
}
