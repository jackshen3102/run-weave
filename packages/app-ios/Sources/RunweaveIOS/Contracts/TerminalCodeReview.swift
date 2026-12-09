import Foundation

enum TerminalCodeReviewKind: String, Codable, Equatable {
  case code
  case plan
}

let terminalPlanReviewMaxFiles = 5

struct TerminalCodeReviewPlanCandidatesResponse: Decodable {
  let projectId: String
  let rootPath: String
  let candidates: [ContextHandoffPreview.PlanFile]
}

struct TerminalCodeReviewRun: Decodable, Identifiable {
  struct Failure: Decodable { let code: String; let message: String }
  let kind: String?
  let planFilePaths: [String]?
  let sourceThreadId: String?
  let reviewId: String
  let scope: String?
  let caseId: String?
  let caseStatus: String?
  let round: Int?
  let caseReportedRounds: Int?
  let autoRoundLimitReached: Bool?
  let requestId: String
  let projectId: String
  let phase: String
  let createdAt: String
  let updatedAt: String
  let reviewerTerminalId: String?
  let reviewerPanelId: String?
  let reviewerProvider: String?
  let reviewerProfileId: String?
  let reviewerSelectionNote: String?
  let reportId: String?
  let stale: Bool
  let delivery: String
  let error: Failure?
  let deliveryError: String?
  let summary: String?
  let findingCount: Int?
  var id: String { reviewId }
  var reviewKind: TerminalCodeReviewKind { kind == "plan" ? .plan : .code }
  var isPlan: Bool { reviewKind == .plan }
  var active: Bool { ["preparing", "starting", "reviewing"].contains(phase) }
  var busy: Bool { active || ["pending", "writing"].contains(delivery) }
  var caseEnded: Bool { ["passed", "closed"].contains(caseStatus ?? "") }
  func matchesSourceThread(_ currentThreadID: String?) -> Bool {
    sourceThreadId == currentThreadID
  }
  var planTag: String {
    let files = planFilePaths ?? []
    guard let first = files.first else { return "计划 Review" }
    let firstName = (first as NSString).lastPathComponent
    return files.count > 1 ? "计划 Review · \(firstName) 等 \(files.count) 份" : "计划 Review · \(firstName)"
  }
  var reviewerBadge: String? {
    if let profileID = reviewerProfileId, !profileID.isEmpty {
      return "\(profileID) (\(reviewerProvider ?? "codex"))"
    }
    return reviewerProvider == "agy" ? "agy" : nil
  }
  var status: String {
    if caseStatus == "closed" { return isPlan ? "计划审查已结束 · 用户结束" : "审查已结束 · 用户结束" }
    if caseStatus == "passed", (findingCount ?? 0) > 0 {
      return "\(isPlan ? "计划审查事项已完成" : "审查事项已完成") · 本轮发现 \(findingCount ?? 0) 个问题"
    }
    let limitSuffix = (caseStatus == "open" && autoRoundLimitReached == true && !active) ? " · 已达自动复审上限" : ""
    if let error {
      let message: String
      switch error.code {
      case "review_incomplete": message = "验收阻塞：存在覆盖或复现缺口"
      case "review_stale": message = "计划已修改，旧报告仅对应发审版本，不能作为当前版本通过"
      default: message = error.message
      }
      return message + limitSuffix
    }
    if phase == "completed" {
      let label = ["skipped": "无需回传", "pending": "等待回传", "writing": "正在回传", "written": "已回传", "unavailable": "仅展示报告", "target_changed": "来源已变化", "unknown": "回传未确认"][delivery] ?? ""
      let result: String
      if findingCount == 0 {
        if isPlan {
          result = scope == "plan" ? "计划审查完成 · 未发现问题 · 目标未核验" : "计划审查完成 · 未发现问题"
        } else {
          result = scope == "code" ? "代码审查完成 · 未发现 Bug · 目标未核验" : "审查完成 · 未发现 Bug"
        }
      } else {
        result = "\(isPlan ? "计划审查完成" : "审查完成") · 发现 \(findingCount ?? 0) 个问题"
      }
      let staleSuffix = stale ? (isPlan ? " · 计划已变化，旧报告不能算通过" : " · 代码或需求已变化") : ""
      return "\(result) · \(label)\(staleSuffix)\(limitSuffix)"
    }
    let phaseLabel: String
    if isPlan {
      phaseLabel = ["preparing": "准备计划审查", "starting": "启动计划审查终端", "reviewing": "正在审查计划", "blocked": "计划审查已阻塞", "failed": "计划审查失败", "cancelled": "计划审查已中断"][phase] ?? phase
    } else {
      phaseLabel = ["preparing": "准备审查", "starting": "启动审查终端", "reviewing": "正在审查", "blocked": "审查已阻塞", "failed": "审查失败", "cancelled": "审查已中断"][phase] ?? phase
    }
    return phaseLabel + limitSuffix
  }
}
struct TerminalCodeReviewExpectedTarget: Decodable {
  let projectId: String
  let threadId: String?
  let provider: String?
}
struct TerminalCodeReviewTarget: Decodable {
  let panelId: String?
  let expectedTarget: TerminalCodeReviewExpectedTarget
}
struct TerminalCodeReviewPage: Decodable {
  let runs: [TerminalCodeReviewRun]
  let before: String?
  let target: TerminalCodeReviewTarget?
}
struct TerminalCodeReviewReport: Decodable {
  let scope: String?
  struct Finding: Decodable {
    let severity: String; let title: String; let path: String; let changeKind: String
    let side: String; let lineStart: Int; let lineEnd: Int; let impact: String
    let basis: String; let evidenceRefs: [String]
  }
  struct Check: Decodable {
    let description: String; let status: String; let environment: String
    let observedResult: String; let evidenceRefs: [String]
    let beforeFingerprint: String?; let afterFingerprint: String?
  }
  struct Change: Decodable { let path: String; let changeKind: String }
  struct Artifact: Decodable { let artifactId: String; let path: String; let mimeType: String }
  let schemaVersion: Int
  let reviewId: String; let snapshotId: String; let fingerprint: String; let summary: String
  let findings: [Finding]; let checks: [Check]; let reviewedChanges: [Change]
  let limitations: [String]; let coverageComplete: Bool; let cleanup: String
  let artifacts: [Artifact]
}
struct TerminalCodeReviewDetail: Decodable {
  struct Snapshot: Decodable {
    let schemaVersion: Int; let snapshotId: String; let head: String?; let rootPath: String
    let fingerprint: String; let capturedAt: String; let omissions: [String]
  }
  let run: TerminalCodeReviewRun
  let snapshot: Snapshot?
  let report: TerminalCodeReviewReport?
}
