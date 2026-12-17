import { deepEqual, equal } from "node:assert/strict";
import { tmuxLogger } from "../../../backend/src/terminal/tmux/internals.ts";
import { waitForTmuxPaneReady } from "../../../backend/src/terminal/tmux/zsh-prompt-readiness.ts";

const fingerprint = "qw-ev:cce93e9e369cffb8";
const timeoutEvent = "terminal.tmux.wait-pane-ready.timeout";
const target = { sessionName: "fixture", socketPath: "fixture.sock" };

async function replay(capture: (ms: number) => string) {
  const { now } = Date;
  const { setTimeout } = globalThis;
  const { warn } = tmuxLogger;
  const warnings: string[] = [];
  const samples: number[] = [];
  let elapsed = 0;
  try {
    // Advance by the real poller's requested delays, independent of host load.
    Date.now = () => elapsed;
    globalThis.setTimeout = ((callback: () => void, ms: number) => {
      elapsed += ms;
      return setTimeout(callback, 0);
    }) as typeof setTimeout;
    tmuxLogger.warn = (event) => warnings.push(event);
    await waitForTmuxPaneReady(
      target,
      async () => ({ promptReady: "", paneDead: false }),
      async () => {
        samples.push(elapsed);
        return capture(elapsed);
      },
    );
    return { warnings, samples, elapsed };
  } finally {
    tmuxLogger.warn = warn;
    globalThis.setTimeout = setTimeout;
    Date.now = now;
  }
}

// Two matching samples 200 ms apart, both inside the 2500 ms timeout.
const result = await replay((ms) => ms < 2200 ? "\n" : "fixture $ \n");
deepEqual(result.samples.slice(-2), [2200, 2400]);
if (result.warnings.length) {
  deepEqual(result.warnings, [timeoutEvent]);
  console.log(`REPRO_FAILED:${fingerprint}:TERMINAL_TMUX_WAIT_PANE_READY_TIMEOUT`);
  process.exitCode = 42;
} else {
  equal(result.elapsed, 2400);
  // One prompt sample is insufficient, and an early prompt must still wait.
  const changing = await replay((ms) => ms < 2400 ? `loading ${ms}` : "fixture $ ");
  deepEqual(changing.warnings, [timeoutEvent]);
  const interrupted = await replay((ms) => {
    if (ms === 2200) throw new Error("Capture unavailable");
    return ms < 2000 ? "" : "fixture $ ";
  });
  deepEqual(interrupted.warnings, [timeoutEvent]);
  const early = await replay(() => "fixture $ ");
  deepEqual(early.warnings, []);
  equal(early.elapsed, 1000);
  console.log(`REPRO_PASSED:${fingerprint}`);
}
