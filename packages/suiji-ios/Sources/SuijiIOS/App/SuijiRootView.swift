import Clarity
import SwiftUI
public struct SuijiRootView: View {
  @StateObject private var session: SuijiSession
  public init(endpoint: URL? = nil) { _session = StateObject(wrappedValue: SuijiSession(endpoint: endpoint)) }
  public var body: some View {
    Group {
      if let info = session.info { CaptureHome(session: session).id(session.environment.rawValue + info.serverId + info.ownerId + session.endpoint) }
      else { ConnectionView(session: session).id(session.environment) }
    }.tint(SuijiTheme.green).task { if !session.endpoint.isEmpty { await session.connect() } }
  }
}
struct CaptureHome: View {
  @ObservedObject var session: SuijiSession
  @StateObject private var browse: BrowseModel
  @StateObject private var work: WorkRecordModel
  @State private var aiPresented = false
  @StateObject private var review: ReviewModel
  init(session: SuijiSession) { self.session = session; _browse = StateObject(wrappedValue: BrowseModel(session:session)); _review = StateObject(wrappedValue: ReviewModel(session: session)); _work = StateObject(wrappedValue: WorkRecordModel(session: session)) }
  @State private var tab = "records"
  @State private var filter = ""
  @State private var taskStatus = "open"
  @State private var query = ""
  @State private var searchVisible = false
  @State private var searchVisibleAtDragStart = false
  @State private var refreshOnRelease = false
  @FocusState private var searchFocused: Bool
  @State private var settings = false
  @State private var trashPresented = false
  private var category: String? { tab == "tasks" ? nil : filter.isEmpty ? nil : filter == "note" ? "idea" : filter }
  private var kind: String? { tab == "tasks" ? "task" : session.info?.features?.materials == true ? nil : filter.isEmpty ? nil : filter }
  private var status: String? { tab == "tasks" ? taskStatus : nil }
  private var visibleRecords: [SuijiRecord] { session.records.filter { $0.material == nil && ($0.deletedAt != nil) == (tab == "trash") && (session.selectedTag.isEmpty || ($0.tags ?? []).contains(session.selectedTag)) && (status == nil || $0.taskStatus?.rawValue == status) } }
  private var loadKey: String { "\(tab)|\(filter)|\(taskStatus)|\(query)|\(session.selectedTag)|\(session.returnHomeRequest)|\(session.materialFrom)|\(session.materialTo)" }
  var body: some View {
    TabView(selection: $tab) {
      NavigationStack {
        feed.navigationTitle("随记").navigationBarTitleDisplayMode(.inline).toolbar {
          ToolbarItem(placement: .topBarTrailing) { Menu { Button("回收站") { trashPresented = true }; Button("连接设置") { settings = true } } label: { Image(systemName:"ellipsis.circle") }.accessibilityLabel("更多") }
        }
      }.id(session.returnHomeRequest).tabItem { Label("记录", systemImage: "square.and.pencil") }.tag("records")
      NavigationStack { feed.navigationTitle("待办") }.id(session.returnHomeRequest).tabItem { Label("待办", systemImage: "checklist") }.tag("tasks")
      NavigationStack { BrowseView(model:browse) }.tabItem { Label("浏览",systemImage:"globe") }.tag("browse")
      if session.info?.features?.workRecords == true {
        NavigationStack { WorkRecordsView(model: work, onReview: { aiPresented = true }) }.tabItem { Label("工作", systemImage: "briefcase") }.tag("work")
      } else {
        NavigationStack { ReviewView(session: session, model: review) }.id(session.returnHomeRequest).tabItem { Label("AI", systemImage: "sparkles") }.tag("ai")
      }
    }.task(id: loadKey) { if tab != "ai" && tab != "work" && tab != "browse" { await session.load(kind: kind, status: status, q: query, tag: session.selectedTag, trash: tab == "trash", hideClosedTasks: tab == "records", category: session.info?.features?.materials == true ? category : nil) } }
      .sheet(item: $session.editor, onDismiss: { Task { await session.load(kind: kind, status: status, q: query, tag: session.selectedTag, trash: tab == "trash", hideClosedTasks: tab == "records", category: session.info?.features?.materials == true ? category : nil) } }) { RecordEditorSheet(session: session, model: $0, availableTags: session.availableTags) }
      .onChange(of: session.returnHomeRequest) { _, _ in
        tab = "records"
      }
      .onReceive(session.$selectedTag.dropFirst()) { _ in if tab == "ai" { tab = "records" } }
      .onDisappear { review.stopWatching() }
      .sheet(isPresented: $aiPresented) {
        NavigationStack {
          ReviewView(session: session, model: review).toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("返回") { aiPresented = false } }
          }
        }
        .modifier(SuijiModalBrowserHost(session: session, returnLabel: "返回回顾"))
        .mobileAnalyticsScreen(.aiReview)
      }
      .onChange(of: tab) { _, value in if value == "work" { Task { await work.load() } } }
      .sheet(isPresented:$trashPresented, onDismiss:{ Task { await session.load(kind:kind,status:status,q:query,tag:session.selectedTag,hideClosedTasks:tab == "records",category:category) } }) {
        NavigationStack { List {
          NavigationLink("浏览回收站") { BrowseTrashView(model:browse) }
          Section("记录回收站") { ForEach(session.records.filter { $0.deletedAt != nil }) { record in NavigationLink { RecordDetail(session:session,original:record) } label: { Text(record.body).lineLimit(3) } }
            if session.nextCursor != nil { Button("加载更多") { Task { await session.load(kind:nil,status:nil,q:"",more:true,trash:true) } } }
          }
        }.clarityMask().navigationTitle("回收站").toolbar { Button("关闭") { trashPresented = false } }.task { await session.load(kind:nil,status:nil,q:"",trash:true) } }
        .modifier(SuijiModalBrowserHost(session: session, returnLabel: "返回回收站"))
        .mobileAnalyticsScreen(.trash)
      }
      .sheet(isPresented: $settings) { ConnectionSettingsView(session: session) }
      .modifier(SuijiBrowserHost(session: session, settingsPresented: $settings))
      .mobileAnalyticsScreen(
        tab == "tasks" ? .tasks
          : tab == "browse" ? .browse
          : tab == "work" ? .work
          : tab == "trash" ? .trash
          : tab == "ai" ? .aiReview
          : .records
      )
  }
  private var feed: some View {
    ScrollView {
      LazyVStack(spacing: 14) {
        if searchVisible { searchField }
        if tab == "tasks" { FilterBar(values: TaskStatus.allCases.map { ($0.rawValue, $0.label) }, selected: $taskStatus) }
        else { FilterBar(values: [("", "全部"), ("note", "想法"), ("task", "待办")], selected: $filter) }
        if category == "material" { MaterialFeedControls(session: session) }
        TagFilter(available: session.availableTags, selected: $session.selectedTag)
        if !session.message.isEmpty { Text(session.message).clarityMask().foregroundStyle(.orange); Button("重新读取") { Task { await session.load(kind: kind, status: status, q: query, tag: session.selectedTag, trash: tab == "trash", hideClosedTasks: tab == "records", category: session.info?.features?.materials == true ? category : nil) } } }
        if session.loading && visibleRecords.isEmpty { ProgressView("正在读取") }
        else if visibleRecords.isEmpty { EmptyState(title: category == "material" ? "当前日期与筛选下没有素材" : (query.isEmpty && session.selectedTag.isEmpty) ? (tab == "trash" ? "回收站为空" : "还没有记录") : "没有搜索结果", detail: (query.isEmpty && session.selectedTag.isEmpty) ? (tab == "trash" ? "删除的记录会保留在这里，可随时恢复。" : "点右下角加号，记下此刻的想法。") : "试试其他标签或更短的关键词。") }
        ForEach(visibleRecords) { record in
          if category == "material", let material = record.material,
            visibleRecords.first(where: { $0.material?.materialDate == material.materialDate })?.id == record.id {
            Text(material.materialDate).font(.headline).frame(maxWidth: .infinity, alignment: .leading)
          }
          RecordCard(record: record, pending: session.pendingStatuses.contains(record.id), busy: session.statusBusy.contains(record.id), onStatusChange: { target in
            Task { await session.changeRecord(record, action: .status(target)) }
          }, onTag: { session.selectedTag = $0 }) {
            RecordDetail(session: session, original: record, onReview: { item in
              if !review.running && !review.pending { review.scope = .record(item.id) }; if session.info?.features?.workRecords == true { aiPresented = true } else { tab = "ai" }
            })
          }
        }
        if let cursor = session.nextCursor {
          VStack(spacing: 8) {
            if let error = session.loadMoreError {
              Text(error).clarityMask().font(.footnote).foregroundStyle(.secondary)
              Button("重试加载") { loadNextPage() }
            } else {
              ProgressView("正在加载更多")
                .onAppear { loadNextPage() }
            }
          }.frame(maxWidth: .infinity).padding(.vertical, 12)
            // A new cursor must trigger again if a short page leaves the footer visible.
            .id(cursor)
        }
      }.padding(.horizontal, 20).padding(.bottom, 90)
    }.background(SuijiTheme.background)
      .onScrollGeometryChange(for: Bool.self) { geometry in
        geometry.contentOffset.y + geometry.contentInsets.top < -56
      } action: { _, pulledDown in
        if pulledDown {
          if searchVisibleAtDragStart { refreshOnRelease = true }
          else if !searchVisible { withAnimation(.easeInOut(duration: 0.2)) { searchVisible = true } }
        }
      }
      .onScrollPhaseChange { previous, phase in
        if phase == .tracking || (phase == .interacting && previous != .tracking) {
          searchVisibleAtDragStart = searchVisible; refreshOnRelease = false
        }
        if previous == .interacting && phase != .interacting && phase != .tracking && refreshOnRelease {
          refreshOnRelease = false
          if !session.loading { Task { await session.load(kind: kind, status: status, q: query, tag: session.selectedTag, trash: tab == "trash", hideClosedTasks: tab == "records", category: session.info?.features?.materials == true ? category : nil) } }
        }
      }
      .scrollDismissesKeyboard(.interactively)
      .overlay(alignment: .bottomTrailing) { if tab != "trash" { CaptureButton { Task { await session.openEditor(material: category == "material") } }.padding(20) } }
  }
  private func loadNextPage() {
    Task { await session.load(kind: kind, status: status, q: query, tag: session.selectedTag, more: true, trash: tab == "trash", hideClosedTasks: tab == "records", category: session.info?.features?.materials == true ? category : nil) }
  }
  private var searchField: some View {
    HStack(spacing: 12) {
      HStack(spacing: 8) {
        Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
        TextField("搜索正文或跟进", text: $query).clarityMask()
          .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.search)
          .focused($searchFocused).accessibilityIdentifier("record-search")
        if !query.isEmpty {
          Button { query = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary) }
            .accessibilityLabel("清空搜索")
        }
      }.padding(12).background(SuijiTheme.surface, in: RoundedRectangle(cornerRadius: 12))
      Button("取消") {
        searchFocused = false; query = ""
        withAnimation(.easeInOut(duration: 0.2)) { searchVisible = false }
      }.fixedSize()
    }.padding(.top, 8)
  }
}
