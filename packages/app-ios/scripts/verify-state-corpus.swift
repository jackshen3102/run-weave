import Foundation

// Minimal non-state contract stubs required only when compiling standalone via
// swiftc -O -parse-as-library without DeviceStatus.swift / ScheduledTasks.swift.
struct DeviceStatusSnapshot: Decodable {}
struct ScheduledTaskSource: Codable, Equatable, Hashable {
  let type: String
  let taskId: String
  let runId: String
}

private struct CorpusFile: Decodable {
  let schemaVersion: Int
  let cases: [CorpusCase]
}

private struct CorpusCase: Decodable {
  let id: String
  let category: String
  let description: String
  let expectedFail: Bool?
  let clientReplay: ClientReplaySpec?
}

private struct ClientReplaySpec: Decodable {
  let `protocol`: String
  let initialSession: InitialClientSession
  let wsEvents: [TerminalEvent]
  let expectedFrames: [ExpectedFrame]
}

private struct InitialClientSession: Decodable {
  let terminalSessionId: String
  let projectId: String
  let status: String
  let cwd: String
  let command: String
  let activeCommand: String?
  let terminalState: TerminalState
  let programStatus: TerminalProgramStatus?
  let displayStatus: String
  let displayStatusLabel: String
  let doneAt: String?
  let completionRevision: Int?
  let acknowledgedCompletionRevision: Int?
  let projectionRevision: Int?
}

private struct ExpectedProgramStatus: Decodable {
  let state: String
  let source: String
  let kind: String?
}

private struct ExpectedFrame: Decodable {
  let status: String
  let terminalState: TerminalState
  let programStatus: ExpectedProgramStatus?
  let displayStatus: String
  let displayStatusLabel: String
  let doneAt: String?
  let completionRevision: Int?
  let acknowledgedCompletionRevision: Int?
  let unlabelable: Bool?

  private enum CodingKeys: String, CodingKey {
    case status, terminalState, programStatus, displayStatus, displayStatusLabel
    case doneAt, completionRevision, acknowledgedCompletionRevision, unlabelable
  }

  let hasProgramStatusField: Bool
  let hasDoneAtField: Bool

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    status = try container.decode(String.self, forKey: .status)
    terminalState = try container.decode(TerminalState.self, forKey: .terminalState)
    hasProgramStatusField = container.contains(.programStatus)
    programStatus = try container.decodeIfPresent(ExpectedProgramStatus.self, forKey: .programStatus)
    displayStatus = try container.decode(String.self, forKey: .displayStatus)
    displayStatusLabel = try container.decode(String.self, forKey: .displayStatusLabel)
    hasDoneAtField = container.contains(.doneAt)
    doneAt = try container.decodeIfPresent(String.self, forKey: .doneAt)
    completionRevision = try container.decodeIfPresent(Int.self, forKey: .completionRevision)
    acknowledgedCompletionRevision = try container.decodeIfPresent(Int.self, forKey: .acknowledgedCompletionRevision)
    unlabelable = try container.decodeIfPresent(Bool.self, forKey: .unlabelable)
  }
}

private func compareFrame(
  label: String,
  actual: HomeTerminal,
  expected: ExpectedFrame
) -> [String] {
  if expected.unlabelable == true { return [] }
  var diffs: [String] = []
  if actual.status != expected.status {
    diffs.append("\(label).status: actual=\(actual.status) expected=\(expected.status)")
  }
  if actual.terminalState.state != expected.terminalState.state {
    diffs.append("\(label).terminalState.state: actual=\(actual.terminalState.state) expected=\(expected.terminalState.state)")
  }
  if actual.terminalState.agent != expected.terminalState.agent {
    diffs.append("\(label).terminalState.agent: actual=\(actual.terminalState.agent ?? "nil") expected=\(expected.terminalState.agent ?? "nil")")
  }
  if expected.hasProgramStatusField {
    if actual.programStatus?.state != expected.programStatus?.state {
      diffs.append("\(label).programStatus.state: actual=\(actual.programStatus?.state ?? "nil") expected=\(expected.programStatus?.state ?? "nil")")
    }
    if actual.programStatus?.source != expected.programStatus?.source {
      diffs.append("\(label).programStatus.source: actual=\(actual.programStatus?.source ?? "nil") expected=\(expected.programStatus?.source ?? "nil")")
    }
    if actual.programStatus?.kind != expected.programStatus?.kind {
      diffs.append("\(label).programStatus.kind: actual=\(actual.programStatus?.kind ?? "nil") expected=\(expected.programStatus?.kind ?? "nil")")
    }
  }
  if actual.displayStatus != expected.displayStatus {
    diffs.append("\(label).displayStatus: actual=\(actual.displayStatus) expected=\(expected.displayStatus)")
  }
  if actual.displayStatusLabel != expected.displayStatusLabel {
    diffs.append("\(label).displayStatusLabel: actual=\(actual.displayStatusLabel) expected=\(expected.displayStatusLabel)")
  }
  if expected.hasDoneAtField && actual.doneAt != expected.doneAt {
    diffs.append("\(label).doneAt: actual=\(actual.doneAt ?? "nil") expected=\(expected.doneAt ?? "nil")")
  }
  if let expComp = expected.completionRevision, (actual.completionRevision ?? 0) != expComp {
    diffs.append("\(label).completionRevision: actual=\(actual.completionRevision ?? 0) expected=\(expComp)")
  }
  if let expAck = expected.acknowledgedCompletionRevision, (actual.acknowledgedCompletionRevision ?? 0) != expAck {
    diffs.append("\(label).acknowledgedCompletionRevision: actual=\(actual.acknowledgedCompletionRevision ?? 0) expected=\(expAck)")
  }
  return diffs
}

@main
struct VerifyStateCorpusMain {
  static func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    var mode = "all"
    var corpusPath: String?
    var i = 0
    while i < args.count {
      if args[i] == "--mode", i + 1 < args.count {
        mode = args[i + 1]
        i += 2
      } else if args[i] == "--holdout", i + 1 < args.count {
        corpusPath = args[i + 1]
        i += 2
      } else if !args[i].hasPrefix("--") {
        corpusPath = args[i]
        i += 1
      } else {
        i += 1
      }
    }

    guard let resolvedPath = corpusPath else {
      fputs("Usage: verify-state-corpus [--mode legacy-baseline|all] [--holdout <path>] <corpus.json>\n", stderr)
      exit(2)
    }

    let data: Data
    do {
      data = try Data(contentsOf: URL(fileURLWithPath: resolvedPath))
    } catch {
      fputs("Failed to read corpus at \(resolvedPath): \(error)\n", stderr)
      exit(1)
    }

    let corpus: CorpusFile
    do {
      corpus = try JSONDecoder().decode(CorpusFile.self, from: data)
    } catch {
      fputs("Failed to decode corpus JSON: \(error)\n", stderr)
      exit(1)
    }

    var totalClientCases = 0
    var passedCases = 0
    var expectedFailTotal = 0
    var expectedFailVerified = 0
    var unexpectedPasses = 0
    var unexpectedFailures = 0
    var failures: [String] = []
    var caseResults: [[String: Any]] = []

    for item in corpus.cases {
      guard let replay = item.clientReplay else { continue }
      let isExpectedFail = item.expectedFail == true
      if mode == "legacy-baseline", replay.protocol == "v2", !isExpectedFail {
        continue
      }

      let initSession = replay.initialSession
      let terminal = HomeTerminal(
        terminalSessionId: initSession.terminalSessionId,
        projectId: initSession.projectId,
        alias: "session-1",
        pinnedAt: nil,
        doneAt: initSession.doneAt,
        title: "session-1",
        subtitle: initSession.cwd,
        conversationKey: nil,
        conversationPreview: nil,
        conversationRevision: nil,
        command: initSession.command,
        activeCommand: initSession.activeCommand,
        cwd: initSession.cwd,
        status: initSession.status,
        displayStatus: initSession.displayStatus,
        displayStatusLabel: initSession.displayStatusLabel,
        terminalState: initSession.terminalState,
        programStatus: initSession.programStatus,
        projectionRevision: initSession.projectionRevision,
        completionRevision: initSession.completionRevision ?? 0,
        acknowledgedCompletionRevision: initSession.acknowledgedCompletionRevision ?? 0,
        lastActivityAt: "2026-12-03T00:00:00Z"
      )
      var overview = HomeOverview(
        projects: [
          TerminalProject(
            projectId: initSession.projectId,
            name: "project-1",
            path: initSession.cwd,
            createdAt: "2026-12-03T00:00:00Z",
            isDefault: true
          )
        ],
        sessions: [terminal]
      )

      var caseDiffs: [String] = []
      for (idx, event) in replay.wsEvents.enumerated() {
        HomeOverviewEventPatcher.patch([event], into: &overview)
        if idx < replay.expectedFrames.count, let patched = overview.sessions.first {
          caseDiffs.append(contentsOf: compareFrame(
            label: "ios.frame[\(idx)]",
            actual: patched,
            expected: replay.expectedFrames[idx]
          ))
        }
      }

      if isExpectedFail {
        expectedFailTotal += 1
        if !caseDiffs.isEmpty {
          expectedFailVerified += 1
          caseResults.append(["id": item.id, "passed": true, "expectedFail": true])
        } else {
          unexpectedPasses += 1
          caseResults.append(["id": item.id, "passed": false, "expectedFail": true])
          failures.append("\(item.id): marked expectedFail=true but PASSED in Swift mode=\(mode)")
        }
        continue
      }

      totalClientCases += 1
      if caseDiffs.isEmpty {
        passedCases += 1
        caseResults.append(["id": item.id, "passed": true])
      } else {
        unexpectedFailures += 1
        caseResults.append(["id": item.id, "passed": false])
        failures.append("\(item.id): \(caseDiffs.joined(separator: " | "))")
      }
    }

    let rate = totalClientCases > 0 ? Double(passedCases) / Double(totalClientCases) * 100.0 : 100.0
    let caseResultsJson: String
    if let encoded = try? JSONSerialization.data(withJSONObject: caseResults, options: []),
       let str = String(data: encoded, encoding: .utf8) {
      caseResultsJson = str
    } else {
      caseResultsJson = "[]"
    }
    print("""
    {
      "mode": "\(mode)",
      "corpusPath": "\(resolvedPath)",
      "totalClientCases": \(totalClientCases),
      "passedCases": \(passedCases),
      "ios_consistency_rate": \(String(format: "%.2f", rate)),
      "expectedFailTotal": \(expectedFailTotal),
      "expectedFailVerified": \(expectedFailVerified),
      "unexpectedPasses": \(unexpectedPasses),
      "unexpectedFailures": \(unexpectedFailures),
      "caseResults": \(caseResultsJson)
    }
    """)
    if !failures.isEmpty {
      for line in failures {
        fputs("FAIL \(line)\n", stderr)
      }
      exit(1)
    }
  }
}
