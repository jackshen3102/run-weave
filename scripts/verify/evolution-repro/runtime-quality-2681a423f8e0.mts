import { deepStrictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const fingerprint = "qw-ev:2681a423f8e01a93";
const sources = new URL("../../../packages/app-ios/Sources/RunweaveIOS/", import.meta.url);
const controller = readFileSync(new URL("Features/Terminal/SessionController.swift", sources), "utf8");
const uploader = readFileSync(new URL("Services/QualityDiagnosticsUploader.swift", sources), "utf8");

// Execute the Swift handlers in callback order without UIKit, a live socket or timers.
// Missing source boundaries are harness errors, never a successful recovery.
function section(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Missing Swift section ${start} … ${end}`);
  return source.slice(from, to);
}

const output = execFileSync("swift", ["-"], {
  encoding: "utf8",
  input: `
import Foundation

enum APIError: Error { case http(Int) }
enum QualityDiagnosticsUploader {
  ${section(uploader, "static func connectionFailureCode(", "private static func derivedFailureFields(")}
}

final class ClientDiagnosticOperation {
  enum Stage: String { case confirmed, stateUpdated, failed }
  var events: [String] = []
  func stage(_ stage: Stage, error: Error? = nil, failureCode: String? = nil) {
    events.append(stage.rawValue + (failureCode.map { ":" + $0 } ?? ""))
  }
}

final class Attempt {
  struct Socket { let closeCode: URLSessionWebSocketTask.CloseCode }
  var socket: Socket?
  var connectionDiagnostics: ClientDiagnosticOperation?
  var connected = false
  var sentSize: (Int, Int)?
  var failure: String?
  var records: [String] = []
  func record(_ event: String) { records.append(event) }

  func run(confirmed: Bool, closeCode: Int?, error: Error) -> [String] {
    socket = closeCode.map { Socket(closeCode: .init(rawValue: $0)!) }
    let action = ClientDiagnosticOperation()
    ${section(controller, "self.connectionDiagnostics = action", "var connectedAt:")}
    if confirmed {
      ${section(controller, "connected = true", "runtimeKind = kind")}
      // The resize send fails first. The receive then throws before any close frame.
      let payload: [String: Any] = ["type": "resize"]
      ${section(controller, "let isInput = payload", "socket.cancel(with:")}
      precondition(records == ["resize.unconfirmed"] && !connected)
    }
    ${section(controller, "let closeCode = self.socket?", "var details: [String: Any]")}
    return action.events
  }
}

let reset = POSIXError(.ECONNRESET)
let results = [
  Attempt().run(confirmed: false, closeCode: 0, error: reset),
  Attempt().run(confirmed: false, closeCode: 1013, error: reset),
  Attempt().run(confirmed: false, closeCode: nil, error: APIError.http(503)),
  Attempt().run(confirmed: true, closeCode: 0, error: reset),
]
print(String(decoding: try JSONEncoder().encode(results), as: UTF8.self))
`,
});

const [early, busy, ticket, recovered] = JSON.parse(output);
deepStrictEqual(early, ["failed:SOCKET_ERROR"]);
deepStrictEqual(busy, ["failed:WS_CLOSE_1013"]);
deepStrictEqual(ticket, ["failed:HTTP_503"]);
const success = ["confirmed", "stateUpdated"];
if (recovered.includes("failed:SOCKET_ERROR")) {
  deepStrictEqual(recovered, [...success, "failed:SOCKET_ERROR"]);
  console.log(`REPRO_FAILED:${fingerprint}:SOCKET_ERROR`);
  process.exitCode = 42;
} else {
  deepStrictEqual(recovered, success);
  console.log(`REPRO_PASSED:${fingerprint}`);
}
