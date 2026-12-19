import PDFKit
import SwiftUI
import UIKit

struct FilePreview: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var session: AppSession
  let projectID: String
  let file: SelectedFile
  @ObservedObject var model: ProjectChangesModel
  var relatedChange: SelectedFile?
  var didLoad: (() -> Void)?
  var targetLine: Int?
  var targetColumn: Int?
  var onClose: (() -> Void)?
  @State private var payload: PreviewFile?
  @State private var diff: PreviewDiff?
  @State private var lines: [DiffLine] = []
  @State private var image: UIImage?
  @State private var htmlURL: URL?
  @State private var videoURL: URL?
  @State private var pdfDocument: PDFDocument?
  @State private var failure: String?
  @State private var loading = true
  @State private var mode = "preview"
  @State private var copied = false
  @State private var fullImage = false
  @State private var showingChange = false
  @State private var loadedMode: String?
  @State private var loadRevision = 0
  @State private var mutation: PreviewMutation?
  @State private var loadedAPI: APIClient?
  @State private var editor: FileEditTarget?

  init(
    session: AppSession, projectID: String, file: SelectedFile, model: ProjectChangesModel,
    relatedChange: SelectedFile? = nil,
    didLoad: (() -> Void)? = nil, targetLine: Int? = nil, targetColumn: Int? = nil, onClose: (() -> Void)? = nil
  ) {
    self.session = session
    self.projectID = projectID
    self.file = file
    self.model = model
    self.relatedChange = relatedChange
    self.didLoad = didLoad
    self.targetLine = targetLine
    self.targetColumn = targetColumn
    self.onClose = onClose
    _mode = State(initialValue: (file.changeKind == nil && targetLine == nil) || isPreviewImage(file.path) || isPreviewPdf(file.path) ? "preview" : "source")
  }

  private var content: String { diff?.previewContent ?? payload?.content ?? "" }
  private var suffix: String { (file.path as NSString).pathExtension.lowercased() }
  // A transport retry must not remove MarkdownPreview (and its presented
  // browser). Keep the loaded, read-only document while its request is retried.
  private var retainsMarkdown: Bool {
    mode == "preview" && ["md", "markdown"].contains(suffix)
      && (payload != nil || diff?.previewContent != nil)
  }
  private var isImage: Bool {
    diff?.contentKind == "image" || (diff?.contentKind == nil && isPreviewImage(file.path))
  }
  private var isVideo: Bool { file.changeKind == nil && isPreviewVideo(file.path) }
  private var isPdf: Bool {
    file.changeKind == nil ? isPreviewPdf(file.path) : diff?.contentKind == "pdf"
  }
  private var canEdit: Bool {
    file.changeKind == nil && !file.readonly && !isImage && !isVideo && !isPdf
      && !loading && failure == nil && payload?.base == "project"
      && payload?.readonly == false && payload?.mtimeMs != nil
      && loadedAPI != nil && loadedAPI === session.api
  }
  private var canSwitch: Bool {
    ["md", "markdown", "svg", "html", "htm"].contains(suffix) && !isImage && !isPdf && diff?.problem == nil
  }
  private var versionLabel: String? {
    guard file.changeKind != nil, let diff else { return nil }
    if diff.newSide == nil, isImage { return "工作区版本（服务器尚不支持 Git 图片版本）" }
    return diff.versionLabel
  }
  var body: some View {
    VStack(spacing: 4) {
      Text(file.path).font(.caption).foregroundColor(.secondary).lineLimit(2)
        .padding(.horizontal).padding(.top, 8)
      if let versionLabel { Text(versionLabel).font(.caption).foregroundColor(.secondary) }
      if let oldPath = diff?.oldPath, oldPath != file.path {
        Text("重命名自：\(oldPath)").font(.caption).foregroundColor(.secondary)
      }
      if canSwitch {
        Picker("查看方式", selection: $mode) {
          Text(file.changeKind == nil ? "Source" : "Diff").tag("source")
          Text("Preview").tag("preview")
        }.pickerStyle(.segmented).padding(.horizontal)
      }
      ZStack {
        if loading && !retainsMarkdown {
          ProgressView("正在加载…")
        } else if let failure {
          VStack(spacing: 12) {
            Text(failure).foregroundColor(.red).multilineTextAlignment(.center)
            Button(isVideo || isPdf ? "重试" : "重新加载") { loadedMode = nil; loadRevision += 1 }
              .buttonStyle(.bordered)
          }.padding()
        } else if (!loading && failure == nil) || retainsMarkdown {
          if let problem = diff?.problem {
            VStack(spacing: 10) {
              Text(problem).foregroundColor(.secondary).multilineTextAlignment(.center)
              if let size = diff?.previewSide?.sizeBytes {
                Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file))
                  .font(.caption).foregroundColor(.secondary)
              }
              Button("重新加载") { loadedMode = nil; loadRevision += 1 }.buttonStyle(.bordered)
            }.padding()
          } else if !isImage, !isPdf, mode == "source", file.changeKind != nil {
            if diff?.diffState == "unchanged" || lines.isEmpty {
              Text(content.isEmpty ? "文件为空" : "无文本内容变化").foregroundColor(.secondary).padding()
            } else {
              DiffView(
                lines: lines,
                path: file.path,
                oldContent: diff?.oldContent,
                newContent: diff?.newContent
              )
            }
          } else if let image {
            ImagePreview(image: image, onSingleTap: { fullImage = true })
          } else if isPdf, let pdfDocument {
            PdfPreview(document: pdfDocument)
          } else if isVideo, let videoURL {
            VideoPreview(url: videoURL, reload: { loadedMode = nil; loadRevision += 1 })
          } else if content.isEmpty {
            Text("文件为空").foregroundColor(.secondary).padding()
          } else if mode == "preview", suffix == "svg" {
            SVGPreview(content: content)
          } else if mode == "preview", ["html", "htm"].contains(suffix), let htmlURL {
            HtmlPreview(url: htmlURL)
          } else if mode == "preview", ["md", "markdown"].contains(suffix) {
            MarkdownPreview(session: session, projectID: projectID, path: file.path, content: content)
          } else {
            CodeSourceView(
              content: content,
              path: file.path,
              serverLanguage: payload?.language,
              targetLine: targetLine,
              targetColumn: targetColumn
            )
          }
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .background(Color(uiColor: .systemBackground).ignoresSafeArea())
    .navigationTitle((file.path as NSString).lastPathComponent)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .navigationBarTrailing) {
        if canEdit {
          Button("编辑") {
            if let payload, let loadedAPI {
              editor = FileEditTarget(file: payload, api: loadedAPI, generation: session.generation)
            }
          }.disabled(model.mutating).accessibilityIdentifier("preview-file-edit")
        }
      }
      ToolbarItem(placement: .navigationBarTrailing) {
        Menu {
          Button(copied ? "已复制" : "复制路径") {
            UIPasteboard.general.string = file.path
            copied = true
          }
          if relatedChange != nil {
            Button("查看变更") { showingChange = true }
          }
          if let kind = file.changeKind, kind == "staged" || kind == "working" {
            Button(kind == "staged" ? "Reset · 取消暂存" : "Reset · 丢弃修改", role: .destructive) {
              mutation = .reset(path: file.path, kind: kind, status: file.changeStatus)
            }.disabled(model.mutating)
          }
          if (file.changeKind == nil || file.changeKind == "staged" || file.changeKind == "working"),
             file.changeStatus != "deleted", payload?.base != "filesystem", payload?.readonly != true, !file.readonly, !loading, failure == nil {
            Button("删除文件", role: .destructive) {
              mutation = .delete(path: file.path, mtimeMs: payload?.mtimeMs)
            }.disabled(model.mutating)
          }
          Button("关闭预览") { if let onClose { onClose() } else { dismiss() } }
        } label: {
          Image(systemName: "ellipsis")
        }
        .accessibilityLabel("预览操作")
      }
    }
    .fullScreenCover(item: $editor) { target in
      FileEditor(session: session, projectID: projectID, target: target) { saved in
        payload = saved
        if ["html", "htm"].contains(suffix), mode == "preview" {
          loadedMode = nil
          loadRevision += 1
        } else {
          loadedMode = mode
        }
        Task { await model.refresh(force: true) }
      }
    }
    .fullScreenCover(isPresented: $fullImage) {
      if let image {
        ZStack(alignment: .topTrailing) {
          Color.black.ignoresSafeArea()
          ImagePreview(image: image, onSingleTap: { fullImage = false })
            .ignoresSafeArea()
          Button { fullImage = false } label: {
            Image(systemName: "xmark")
              .font(.headline)
              .foregroundColor(.white)
              .frame(width: 44, height: 44)
              .background(Color.black.opacity(0.55), in: Circle())
          }
          .padding(.trailing, 16)
          .padding(.top, 12)
          .accessibilityLabel("关闭全屏图片")
        }
      }
    }
    .onChange(of: session.api?.connectionID) { _ in
      loadedAPI = nil; videoURL = nil; pdfDocument = nil; loadedMode = nil; loadRevision += 1
    }
    .onChange(of: session.generation) { _ in
      loadedAPI = nil; loadedMode = nil; loadRevision += 1
    }
    .modifier(PreviewMutationConfirmation(model: model, target: $mutation))
    // Each presented level dismisses through its own native navigation binding.
    // Clearing only the root link does not pop a nested preview on iOS.
    .onChange(of: model.mutationRevision) { _ in dismiss() }
    .background {
      NavigationLink(isActive: $showingChange) {
        if let relatedChange {
          FilePreview(session: session, projectID: projectID, file: relatedChange, model: model)
        }
      } label: {
        EmptyView()
      }
      .hidden()
    }
    .task(id: "\(mode):\(loadRevision)") {
      // A child navigation pop must not replace the retained content with a spinner.
      guard loadedMode != mode else { return }
      // Reuse already-loaded content when toggling Source/Preview for Markdown & SVG.
      if loadedMode != nil, ["md", "markdown", "svg"].contains(suffix),
         failure == nil, (file.changeKind == nil ? payload != nil : diff != nil) {
        loadedMode = mode
        return
      }
      await load(mode: mode)
    }
  }
  private func load(mode: String) async {
    loadedAPI = nil
    loading = true
    failure = nil
    image = nil
    htmlURL = nil
    videoURL = nil
    pdfDocument = nil
    if !retainsMarkdown { diff = nil }
    lines = []
    if file.changeKind == nil, let api = session.api {
      if isPreviewImage(file.path), mode == "preview" {
        let saved: Data? = await api.previewSnapshot(
          projectID: projectID, resource: "asset",
          query: ["path": file.path], decode: { $0 })
        guard !Task.isCancelled else { return }
        if let saved, let decoded = UIImage(data: saved) {
          image = decoded
          loading = false
        }
      } else if !isVideo, !isPdf {
        let saved: PreviewFile? = await api.previewSnapshot(
          projectID: projectID, resource: "file",
          query: ["path": file.path])
        guard !Task.isCancelled else { return }
        if let saved {
          payload = saved
          loading = false
        }
      }
    }
    do {
      if let kind = file.changeKind {
        let value = try await session.withConnection {
          try await $0.diff(
            projectID: projectID,
            path: file.path,
            kind: kind,
            baseOid: file.baseOid,
            commitOid: file.commitOid,
            force: true
          )
        }
        guard !Task.isCancelled else { return }
        diff = value
        if value.problem == nil {
          if isImage {
            if let side = value.previewSide, let version = side.version {
              let data = try await session.withConnection {
                try await $0.changeAsset(
                  projectID: projectID,
                  path: file.path,
                  kind: kind,
                  side: value.status == "deleted" ? "old" : "new",
                  version: version,
                  baseOid: file.baseOid,
                  commitOid: file.commitOid
                )
              }
              guard !Task.isCancelled else { return }
              guard let decoded = UIImage(data: data) else {
                failure = "图片无法解码，请重新加载或检查文件格式"
                loading = false
                return
              }
              image = decoded
            } else if file.changeStatus == "deleted" {
              failure = "服务器尚不支持已删除图片的版本预览"
              loading = false
              return
            } else {
              await loadImage()
            }
          } else if value.contentKind == "pdf" {
            guard let side = value.previewSide, let version = side.version else {
              failure = "PDF 版本不可用，请重新加载"
              loading = false
              return
            }
            let data = try await session.withConnection {
              try await $0.changePdf(
                projectID: projectID,
                path: file.path,
                kind: kind,
                side: value.status == "deleted" ? "old" : "new",
                version: version,
                baseOid: file.baseOid,
                commitOid: file.commitOid
              )
            }
            guard !Task.isCancelled else { return }
            guard applyDecodedPdf(data) else {
              loading = false
              return
            }
          } else {
            let built = await Task.detached(priority: .userInitiated) {
              DiffBuilder.build(old: value.oldContent, new: value.newContent)
            }.value
            guard !Task.isCancelled else { return }
            lines = built
            if mode == "preview", ["html", "htm"].contains(suffix) {
              guard let version = value.previewSide?.version else {
                failure = "HTML 版本不可用，请重新加载"
                loading = false
                return
              }
              let ticket = try await session.withConnection {
                try await $0.htmlPreviewTicket(
                  projectID: projectID,
                  path: file.path,
                  changeKind: kind,
                  version: version,
                  baseOid: file.baseOid,
                  commitOid: file.commitOid
                )
              }
              guard !Task.isCancelled else { return }
              if let api = session.api {
                htmlURL = URL(string: api.baseURL.absoluteString + ticket.path)
              }
              if htmlURL == nil { throw APIError.invalidURL }
            }
          }
          guard !Task.isCancelled else { return }
          if failure == nil { didLoad?() }
        }
      } else if isPdf {
        let data = try await session.withConnection {
          try await $0.pdf(projectID: projectID, path: file.path)
        }
        guard !Task.isCancelled else { return }
        guard applyDecodedPdf(data) else {
          loading = false
          return
        }
        didLoad?()
      } else if isVideo {
        let ticket = try await session.withConnection {
          try await $0.videoPreviewTicket(projectID: projectID, path: file.path)
        }
        guard !Task.isCancelled else { return }
        guard let api = session.api, let url = URL(string: api.baseURL.absoluteString + ticket.path) else {
          throw APIError.invalidURL
        }
        videoURL = url
        didLoad?()
      } else if isPreviewImage(file.path) {
        await loadImage()
      } else {
        let (value, api) = try await session.withConnection { api in
          (try await api.file(projectID: projectID, path: file.path), api)
        }
        guard !Task.isCancelled else { return }
        payload = value
        loadedAPI = api
        if mode == "preview", ["html", "htm"].contains(suffix) {
          let ticket = try await session.withConnection {
            try await $0.htmlPreviewTicket(projectID: projectID, path: file.path)
          }
          guard !Task.isCancelled else { return }
          if let api = session.api {
            htmlURL = URL(string: api.baseURL.absoluteString + ticket.path)
          }
          if htmlURL == nil { throw APIError.invalidURL }
        }
      }
    } catch {
      if !Task.isCancelled {
        if file.changeKind != nil, case APIError.http(409) = error {
          failure = "文件或变更版本已变化，请重新加载；若变更已消失，请返回刷新列表。"
        } else if isPdf, case APIError.http(403) = error {
          failure = "无权预览项目范围外的 PDF 文件"
        } else if isPdf, case APIError.http(404) = error {
          failure = "PDF 文件不存在，或电脑版本尚不支持 PDF 预览"
        } else if isPdf, case APIError.http(413) = error {
          failure = "PDF 文件超过 50 MiB 上限，暂不支持预览"
        } else if isPdf, case APIError.http(415) = error {
          failure = "此文件不是有效的 PDF 格式，或文件为空"
        } else if isVideo, case APIError.http(415) = error {
          failure = "此文件不是受支持的视频格式"
        } else if isVideo, case APIError.http(404) = error {
          failure = "视频文件不存在，或电脑版本尚不支持视频预览"
        } else { failure = previewError(error) }
      }
    }
    if !Task.isCancelled {
      loading = false
      if failure == nil { loadedMode = mode }
    }
  }
  private func loadImage() async {
    do {
      let data = try await session.withConnection {
        try await $0.asset(projectID: projectID, path: file.path)
      }
      guard !Task.isCancelled else { return }
      guard let decoded = UIImage(data: data) else {
        failure = "图片无法解码，请重新加载或检查文件格式"
        return
      }
      image = decoded
    } catch { if !Task.isCancelled { failure = previewError(error) } }
  }
  private func applyDecodedPdf(_ data: Data) -> Bool {
    guard let document = PDFDocument(data: data) else {
      failure = "PDF 文件已损坏或无法解析"
      return false
    }
    if document.isLocked {
      failure = "此 PDF 受密码保护，暂不支持预览"
      return false
    }
    if document.pageCount <= 0 {
      failure = "PDF 文件已损坏或无法解析"
      return false
    }
    pdfDocument = document
    return true
  }
}
