import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tmuxLogger } from "../../../backend/src/terminal/tmux/internals.ts";
import {
  TMUX_AGENT_PREPARE_EXIT_OPTION,
  TmuxService,
  type TmuxExecFile,
} from "../../../backend/src/terminal/tmux/service.ts";
import {
  emptyConfiguration,
  initializeConfiguration,
} from "../../../packages/config-node/src/index.ts";

const fingerprint = "qw-ev:10a967f099578b57";
const timeoutEvent = "terminal.tmux.command.timeout";
const configRoot = await mkdtemp(join(tmpdir(), "tmux-timeout-repro-"));
const socketPath = join(configRoot, "runtime", "tmux.sock");
const target = { sessionName: "runweave-fixture", socketPath };
const paneTarget = { ...target, paneId: "%54" };

function makeTimeoutError(): Error & { killed: boolean; code: null; signal: string } {
  return Object.assign(new Error("Command failed: tmux"), {
    killed: true,
    code: null,
    signal: "SIGKILL",
  });
}

function makeExitCodeError(code: number): Error & { code: number } {
  return Object.assign(new Error(`Command failed with exit code ${code}`), { code });
}

interface LoggedError {
  event: string;
  commandCategory?: unknown;
}

const originalError = tmuxLogger.error;
const loggedErrors: LoggedError[] = [];
tmuxLogger.error = (event, fields) => {
  loggedErrors.push({ event, commandCategory: fields?.commandCategory });
};

function createService(execFile: TmuxExecFile): TmuxService {
  return new TmuxService({ socketPath, execFile });
}

try {
  const context = {
    kind: "dev" as const,
    instanceId: "tmux-timeout-repro",
    configRoot,
  };
  await writeFile(
    join(configRoot, "settings.yaml"),
    JSON.stringify(emptyConfiguration(context)),
    { mode: 0o600 },
  );
  initializeConfiguration(context);

  // 1. Repro: transient timeout on a read-only show-options query (matching LV-RQ-c9a4bebadb).
  let showOptionAttempts = 0;
  const showOptionService = createService(async (_file, args) => {
    ok(args.includes("show-options"));
    showOptionAttempts += 1;
    if (showOptionAttempts === 1) throw makeTimeoutError();
    return { stdout: "exit:op-fixture:0\n", stderr: "" };
  });
  const prepareExit = await showOptionService.readPaneOption(
    paneTarget,
    TMUX_AGENT_PREPARE_EXIT_OPTION,
  );
  if (loggedErrors.some((entry) => entry.event === timeoutEvent)) {
    equal(prepareExit, null);
    equal(showOptionAttempts, 1);
    deepEqual(loggedErrors, [
      { event: timeoutEvent, commandCategory: "show-options" },
    ]);
    console.log(`REPRO_FAILED:${fingerprint}:TERMINAL_TMUX_COMMAND_TIMEOUT`);
    process.exitCode = 42;
  } else {
    equal(prepareExit, "exit:op-fixture:0");
    equal(showOptionAttempts, 2);
    deepEqual(loggedErrors, []);

    // 2. Other read-only queries recover cleanly from a single transient timeout.
    for (const check of [
      async () => {
        let attempts = 0;
        const service = createService(async () => {
          attempts += 1;
          if (attempts === 1) throw makeTimeoutError();
          return { stdout: "%54\n", stderr: "" };
        });
        equal(await service.readSelectedPane(target), "%54");
        equal(attempts, 2);
      },
      async () => {
        let attempts = 0;
        const service = createService(async () => {
          attempts += 1;
          if (attempts === 1) throw makeTimeoutError();
          return { stdout: "0|0|0|0|0|0|0|0|80|24\n", stderr: "" };
        });
        equal((await service.readScrollState(paneTarget)).owner, "history");
        equal(attempts, 2);
      },
      async () => {
        let attempts = 0;
        const service = createService(async () => {
          attempts += 1;
          if (attempts === 1) throw makeTimeoutError();
          return { stdout: "", stderr: "" };
        });
        equal(await service.hasSession(target), true);
        equal(attempts, 2);
      },
      async () => {
        let attempts = 0;
        const service = createService(async () => {
          attempts += 1;
          if (attempts === 1) throw makeTimeoutError();
          return { stdout: "pane line\n", stderr: "" };
        });
        equal(await service.capturePaneSnapshot(paneTarget), "pane line");
        equal(attempts, 2);
      },
    ]) {
      await check();
    }
    deepEqual(loggedErrors, []);

    // 3. Persistent timeout on read-only queries must still fail and log once,
    // preserving TTP-006 (has-session infrastructure timeout must not become false).
    let persistentListAttempts = 0;
    const persistentListService = createService(async () => {
      persistentListAttempts += 1;
      throw makeTimeoutError();
    });
    await rejects(persistentListService.listPanes(target));
    equal(persistentListAttempts, 2);
    deepEqual(loggedErrors, [
      { event: timeoutEvent, commandCategory: "list-panes" },
    ]);

    loggedErrors.length = 0;
    let persistentHasSessionAttempts = 0;
    const persistentHasSessionService = createService(async () => {
      persistentHasSessionAttempts += 1;
      throw makeTimeoutError();
    });
    await rejects(persistentHasSessionService.hasSession(target));
    equal(persistentHasSessionAttempts, 2);
    deepEqual(loggedErrors, [
      { event: timeoutEvent, commandCategory: "has-session" },
      { event: "terminal.tmux.has-session.failed", commandCategory: undefined },
    ]);

    // 4. Non-timeout exit code 1 is never retried; transient timeout followed by
    // exit code 1 reports false without logging a timeout incident.
    loggedErrors.length = 0;
    let missingAttempts = 0;
    const missingService = createService(async () => {
      missingAttempts += 1;
      throw makeExitCodeError(1);
    });
    equal(await missingService.hasSession(target), false);
    equal(missingAttempts, 1);
    deepEqual(loggedErrors, []);

    let transientThenMissingAttempts = 0;
    const transientThenMissingService = createService(async () => {
      transientThenMissingAttempts += 1;
      if (transientThenMissingAttempts === 1) throw makeTimeoutError();
      throw makeExitCodeError(1);
    });
    equal(await transientThenMissingService.hasSession(target), false);
    equal(transientThenMissingAttempts, 2);
    deepEqual(loggedErrors, []);

    // 5. Mutating and compound commands must never be retried on timeout.
    for (const [expectedCategory, invoke] of [
      ["send-keys", (service: TmuxService) => service.scrollHistory(paneTarget, -1)],
      [
        "set-option",
        (service: TmuxService) =>
          service.setPaneOption(paneTarget, TMUX_AGENT_PREPARE_EXIT_OPTION, "pending:1"),
      ],
      ["copy-mode", (service: TmuxService) => service.scrollHistory(paneTarget, 1)],
      ["kill-pane", (service: TmuxService) => service.killPane(paneTarget)],
    ] as const) {
      loggedErrors.length = 0;
      let attempts = 0;
      const service = createService(async () => {
        attempts += 1;
        throw makeTimeoutError();
      });
      await rejects(invoke(service));
      equal(attempts, 1);
      deepEqual(loggedErrors, [
        { event: timeoutEvent, commandCategory: expectedCategory },
      ]);
    }

    // 6. Slot handoff must strictly enforce the concurrency limit (<= 8).
    loggedErrors.length = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const releases: Array<() => void> = [];
    const concurrentService = createService(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((resolve) => {
        releases.push(() => {
          inFlight -= 1;
          resolve();
        });
      });
      return { stdout: "%54\n", stderr: "" };
    });
    const batch = Array.from({ length: 10 }, () =>
      concurrentService.readSelectedPane(target),
    );
    while (releases.length < 8) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    equal(maxInFlight, 8);
    // Release one slot and immediately enqueue another command before waiter microtasks run.
    releases.shift()!();
    batch.push(concurrentService.readSelectedPane(target));
    while (releases.length > 0 || inFlight > 0) {
      while (releases.length > 0) releases.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await Promise.all(batch);
    equal(maxInFlight, 8);

    console.log(`REPRO_PASSED:${fingerprint}`);
  }
} finally {
  tmuxLogger.error = originalError;
  await rm(configRoot, { recursive: true, force: true });
}
