import SwiftUI
import Clarity

@available(iOS 17.0, *)
struct ScreenRecordingActivitiesView: View {
    @ObservedObject var session: AppSession
    let day: String
    var openConversation: (TerminalConversation.Target) -> Void
    @State private var snapshot: ScreenAnalysisExport?
    @State private var message = "正在读取事项…"
    @State private var reload = 0
    @State private var retryKeys: [String:String] = [:]
    @State private var retryRevisions: [String:Int] = [:]
    private var scope: String { "\(session.generation):\(session.authenticated):\(session.foreground):\(session.health.status.rawValue):\(day):\(reload)" }
    var body: some View {
        Section {
            Text(message).font(.caption).foregroundStyle(.secondary)
            Button("刷新事项") { reload += 1 }
            ForEach(Array((snapshot?.missingIntervals ?? []).enumerated()), id: \.offset) { _, gap in
                if gap.reason == "failed", let batch = gap.batchID {
                    Button("重试分析缺失区间") { Task {
                        guard let api = session.api, let currentRevision = snapshot?.revision else { return }
                        let rev = retryRevisions[batch] ?? currentRevision; retryRevisions[batch] = rev
                        let generation = session.generation
                        let key = retryKeys[batch] ?? UUID().uuidString; retryKeys[batch] = key
                        do {
                            _ = try await api.screenAnalysisRetry(batchID: batch, revision: rev, operationID: key)
                            if generation == session.generation { retryKeys.removeValue(forKey: batch); retryRevisions.removeValue(forKey: batch); reload += 1 }
                        } catch { if generation == session.generation { message = "重试请求未确认，请刷新后重试" } }
                    } }
                }
            }
            ForEach(snapshot?.cards ?? []) { card in
                NavigationLink {
                    ScreenRecordingActivityDetail(session: session,card: card,evidence: snapshot?.evidence ?? [], openConversation: openConversation)
                        .id("\(session.generation):\(card.cardID):\(card.revision)")
                } label: {
                    VStack(alignment: .leading,spacing: 6) {
                        Text(card.title).font(.headline)
                        Text(card.summary).font(.subheadline)
                        Text(card.actor == "agent" ? "Agent 后台 · 后台执行" : card.actor == "mixed" ? "混合" : "本人活动").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }.clarityMask().task(id: scope) {
            snapshot = nil; message = "正在读取事项…"
            guard session.authenticated, session.foreground, session.health.status == .online, let api = session.api else { message = "当前连接不可用"; return }
            guard !day.isEmpty else { message = "尚未生成事项。录屏可在“录屏记录”中直接回看。"; return }
            let generation = session.generation
            do {
                let value = try await api.screenAnalysisExport(day: day)
                guard !Task.isCancelled, generation == session.generation else { return }
                snapshot = value
                message = value.cards.isEmpty ? "当天尚未生成事项。录屏可直接回看，无需等待事项整理。" : "仅已记录范围 · 上海时间"
                if value.coverage != "complete" { message += " · 覆盖不完整" }
                message += "\n" + value.summary
            } catch { if !Task.isCancelled { message = "事项读取失败，不影响查看录屏。请重试或查看上方录屏记录。" } }
        }
    }
}
@available(iOS 17.0, *)
struct ScreenRecordingActivityDetail: View {
    private struct PlaybackTarget: Identifiable, Hashable {
        let id: String
        let range: ScreenRecordingRange
        let revision: String
        let captureID: String

        static func == (lhs: Self, rhs: Self) -> Bool { lhs.id == rhs.id }
        func hash(into hasher: inout Hasher) { hasher.combine(id) }
    }

    @ObservedObject var session: AppSession
    let card: ScreenAnalysisCard
    let evidence: [ScreenAnalysisEvidence]
    var openConversation: (TerminalConversation.Target) -> Void
    @State private var openingConversation = false
    @State private var resolvingCaptureID: String?
    @State private var playbackTarget: PlaybackTarget?
    @State private var message = ""
    private var online: Bool { session.authenticated && session.foreground && session.health.status == .online }
    private var linkedEvidence: [ScreenAnalysisEvidence] {
        evidence.filter { card.evidenceIDs.contains($0.id) }
    }
    var body: some View {
        List {
            if online {
                Section("事项概述") {
                    Text(card.title).font(.title3.bold())
                    Text(card.summary).font(.subheadline)
                    if !card.detail.isEmpty { Text(card.detail).font(.body).textSelection(.enabled) }
                    Text("事实状态：\(stateLabel(card.state))").font(.caption).foregroundStyle(.secondary)
                }
                if !card.spans.isEmpty {
                    Section("时间段") {
                        ForEach(Array(card.spans.enumerated()), id: \.offset) { _, span in
                            Text("\(time(span.startMs))–\(time(span.endMs))" + (span.actor == "agent" ? " · 后台执行" : ""))
                                .font(.subheadline.monospacedDigit())
                        }
                    }
                }
                if !linkedEvidence.isEmpty {
                    Section("关联证据") {
                        ForEach(linkedEvidence, id: \.id) { item in
                            if let capture = item.captureID {
                                Button {
                                    Task { await resolve(capture) }
                                } label: {
                                    HStack {
                                        Label("查看 \(time(item.occurredAtMs)) 的画面证据", systemImage: "photo")
                                        Spacer()
                                        if resolvingCaptureID == capture {
                                            ProgressView().controlSize(.small)
                                        } else {
                                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                                        }
                                    }
                                }.disabled(resolvingCaptureID != nil)
                            } else if item.source == "agent", let provider = item.provider, let thread = item.threadID {
                                Button {
                                    Task { await resolveConversation(provider: provider, thread: thread) }
                                } label: {
                                    HStack {
                                        Label("打开 \(time(item.occurredAtMs)) 的 Agent 会话", systemImage: "bubble.left.and.bubble.right")
                                        Spacer()
                                        if openingConversation { ProgressView().controlSize(.small) }
                                    }
                                }.disabled(openingConversation)
                            }
                        }
                    }
                }
                if !message.isEmpty {
                    Section { Text(message).foregroundStyle(.orange) }
                }
            } else {
                Text("当前连接不可用")
            }
        }
        .navigationTitle("事项详情")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $playbackTarget) { target in
            if let api = session.api {
                ScreenRecordingPlaybackView(session: session, api: api, range: target.range, revision: target.revision, timeZone: "Asia/Shanghai", initialCaptureID: target.captureID)
            }
        }
        .clarityMask()
        .onChange(of: online) { _, available in if !available { playbackTarget = nil } }
    }
    private func stateLabel(_ state: String) -> String {
        switch state {
        case "confirmed": return "已确认"
        case "inferred": return "推断"
        case "partial": return "部分覆盖"
        case "unverified": return "待核实"
        default: return state
        }
    }
    private func resolveConversation(provider: String, thread: String) async {
        guard online, !openingConversation, let api = session.api else { return }
        openingConversation = true
        defer { openingConversation = false }
        let generation = session.generation
        do {
            guard let target = try await api.screenAnalysisConversation(provider: provider, threadID: thread),
                  target.provider == provider, target.threadId == thread else { throw APIError.invalidResponse }
            guard !Task.isCancelled, generation == session.generation, online else { return }
            // Read the exact panel/thread before opening; the reader repeats this fence on every refresh.
            let source = try await api.terminalConversation(id: target.terminalSessionId,
                panelID: target.panelId, expectedThreadID: target.threadId)
            guard source.target == target, source.availability == "available" else { throw APIError.invalidResponse }
            guard !Task.isCancelled, generation == session.generation, online else { return }
            openConversation(target)
        } catch {
            if generation == session.generation { message = "会话来源已变化或不可用，文字事项保留" }
        }
    }
    private func time(_ ms: Int64) -> String {
        let f = DateFormatter(); f.timeZone = TimeZone(identifier: "Asia/Shanghai"); f.dateFormat = "HH:mm:ss"
        return f.string(from: Date(timeIntervalSince1970: Double(ms)/1000))
    }
    private func resolve(_ id: String) async {
        guard let api = session.api, online, resolvingCaptureID == nil else { return }
        let generation = session.generation
        resolvingCaptureID = id
        message = ""
        defer { if resolvingCaptureID == id { resolvingCaptureID = nil } }
        do {
            let target = try await api.screenAnalysisResolve(captureID: id)
            guard let rangeID = target["rangeID"], let rev = target["catalogRevision"] else { return }
            let value = try await api.screenOpen(rangeID: rangeID, catalogRevision: rev)
            await api.screenClose(viewID: value.viewID)
            guard !Task.isCancelled, generation == session.generation, online else { return }
            playbackTarget = PlaybackTarget(id: "\(id):\(rev)", range: value.timelineRange ?? value.range, revision: rev, captureID: id)
        } catch {
            if generation == session.generation { message = "画面证据已过期或不可用，文字事项保留" }
        }
    }
}
