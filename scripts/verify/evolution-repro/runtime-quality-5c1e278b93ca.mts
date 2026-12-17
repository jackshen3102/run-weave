import { equal, ok } from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { appendFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createScrollbackBuffer } from "../../../backend/src/terminal/scrollback/scrollback-buffer.ts";
import { TmuxOutputPoller } from "../../../backend/src/terminal/tmux/output-poller.ts";
import {
  resolvePaneWatcherKey,
  type WatchedTmuxPane,
} from "../../../backend/src/terminal/tmux/output-watcher-helpers.ts";
import { ProgramStatusStream } from "../../../packages/shared/src/terminal/runtime/program-status.ts";

const fingerprint = "qw-ev:5c1e278b93ca7e00";
const retentionBytes = 1024 * 1024;
const directory = await mkdtemp(join(tmpdir(), "tmux-output-repro-"));

try {
  const filePath = join(directory, "pane.log");
  const terminalSessionId = "fixture-session";
  const target = { sessionName: "fixture", socketPath: "fixture", paneId: "%0" };
  const recorded: string[] = [];
  const watched: WatchedTmuxPane = {
    decoder: new StringDecoder("utf8"),
    filePath,
    generation: 1,
    offset: 0,
    liveProgramOutputOffset: 0,
    programStatusStream: new ProgramStatusStream(),
    programStatusRecords: new Map(),
    outputBuffer: createScrollbackBuffer("", retentionBytes),
    polling: null,
    recordSessionOutput: true,
    reconcileSessionLifecycle: false,
    recorder: { onData: (output) => recorded.push(output), onExit: () => {} },
    target,
    terminalSessionId,
  };
  type PollerArgs = ConstructorParameters<typeof TmuxOutputPoller>;
  const manager = {
    getSession: () => ({ runtimeKind: "tmux", status: "running" }),
    listPanels: () => [],
  } as unknown as PollerArgs[0];
  const poller = new TmuxOutputPoller(
    manager,
    {} as PollerArgs[1],
    undefined,
    retentionBytes,
    new Map([[resolvePaneWatcherKey(terminalSessionId, target.paneId), watched]]),
    async () => {},
    (pane) => {
      pane.generation += 1;
    },
    () => false,
  );

  // Split one UTF-8 character across two polls and a successful compaction.
  const initialOutput = "a".repeat(64 * 1024);
  const emoji = Buffer.from("🙂");
  await writeFile(filePath, Buffer.concat([Buffer.from(initialOutput), emoji.subarray(0, 2)]));
  equal(await poller.pollPane(watched), true);
  equal(recorded.join(""), initialOutput);
  equal((await stat(filePath)).size, 0);

  // A completed burst exceeds both the scrollback limit and the sustained-growth threshold.
  const burst = `burst-start\n${"x".repeat(2 * retentionBytes)}\n完成\n`;
  await appendFile(filePath, Buffer.concat([emoji.subarray(2), Buffer.from(burst)]));
  equal(await poller.pollPane(watched), true);
  equal((await stat(filePath)).size, 0);
  ok(watched.outputBuffer.totalBytes <= retentionBytes);

  ok(recorded.join("") === initialOutput + emoji.toString() + burst, "the recorder must receive the whole burst in order");
  equal(watched.generation, 1);

  // Append once after the poll has fixed its read range, before it checks the
  // transport under lock. No timer or competing process is needed.
  recorded.length = 0;
  const tail = "尾部\n";
  watched.recorder.onData = (output) => {
    recorded.push(output);
    if (recorded.length === 1) {
      appendFileSync(filePath, Buffer.concat([emoji.subarray(2), Buffer.from(tail)]));
    }
  };
  await appendFile(filePath, Buffer.concat([Buffer.from(burst), emoji.subarray(0, 2)]));
  equal(await poller.pollPane(watched), true);
  equal((await stat(filePath)).size, 0);
  const actual = recorded.join("");
  if (watched.generation === 2 && actual === burst) {
    console.log(`REPRO_FAILED:${fingerprint}:TERMINAL_TMUX_OUTPUT_WATCH_TRANSPORT_TRUNCATED`);
    process.exitCode = 42;
  } else {
    ok(actual === burst + emoji.toString() + tail, "the recorder must receive the concurrent append exactly once");
    equal(watched.generation, 1);
    ok(watched.outputBuffer.totalBytes <= retentionBytes);
    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
