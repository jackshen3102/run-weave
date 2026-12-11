import { deepEqual, equal } from "node:assert/strict";
import { writeTerminalHistoryOutput } from "../../../packages/common/src/terminal/history-output.ts";

const fingerprint = "qw-perf:9a1cc62f90690449";
const maxWriteChars = 16 * 1024;
const row = "\x1b[38;5;81mbuild\x1b[0m  rendered 漢字 🙂  ready";
const prefix = " ".repeat(maxWriteChars - 1) + "🙂\x1b[0m";
const rows = Array.from({ length: 5_000 }, (_, index) => `${index}  ${row}`);
const output = [prefix, ...rows].join("\n");
const expected = [prefix, ...rows].join("\r\n");
const writes: Array<{ data: string; callback?: () => void }> = [];
const events: string[] = [];

writeTerminalHistoryOutput({
  terminal: {
    write: (data, callback) => writes.push({ data, callback }),
    scrollToBottom: () => events.push("scroll"),
  },
  output,
  syncSize: () => events.push("size"),
});

equal(writes.map(({ data }) => data).join(""), expected);
deepEqual(events, ["size"]);
for (const { data, callback } of writes.slice(0, -1)) {
  equal(/[\uD800-\uDBFF]$/.test(data), false, "a write must keep surrogate pairs intact");
  callback?.();
}
deepEqual(events, ["size"]);
writes.at(-1)?.callback?.();
deepEqual(events, ["size", "size", "scroll"]);

// xterm checks its time slice between writes. Check the largest indivisible
// parser input directly so a faster or slower host cannot change the result.
if (writes.some(({ data }) => data.length > maxWriteChars)) {
  console.log(`REPRO_FAILED:${fingerprint}:perf_terminal_render_jank`);
  process.exitCode = 42;
} else {
  console.log(`REPRO_PASSED:${fingerprint}`);
}
