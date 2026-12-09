import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { refreshHarnessFacts } from "../harness-facts/refresh.mts";
import { harvestIncidents } from "../harness-evolution/incidents.mts";
import { TaskSupervisionStore } from "../../backend/src/task-supervision/store.ts";

export async function verifyHarvestLifecycle(root: string, repo: string) {
  const home = path.join(root, "evals"),
    runs = path.join(home, "runs");
  const saved = process.env.RUNWEAVE_EVAL_HOME;
  process.env.RUNWEAVE_EVAL_HOME = home;
  await mkdir(runs, { recursive: true });
  const gate = path.join(root, "release");
  const pnpm = execFileSync("which", ["pnpm"], { encoding: "utf8" }).trim();
  // Delay the real replay subprocess after the runner has atomically published its initial manifest.
  await writeFile(
    path.join(root, "pnpm"),
    '#!/bin/sh\nwhile [ ! -f "$REPLAY_GATE" ]; do sleep 0.05; done\nexec "$REAL_PNPM" "$@"\n',
    { mode: 0o700 },
  );
  const sources = {
    stateRoot: root,
    scheduledDb: path.join(root, "unused"),
    supervisionDir: path.join(root, "supervision"),
  };
  const refresh = () => refreshHarnessFacts(sources);
  const collect = () => harvestIncidents({ stateRoot: root });
  const store = new TaskSupervisionStore(sources.supervisionDir);
  await store.load();
  const supervision = new DatabaseSync(path.join(sources.supervisionDir, "supervision.sqlite"));
  const workers = [];
  try {
    supervision.prepare("INSERT INTO watches VALUES ('w','{}')").run();
    const add = supervision.prepare(
      "INSERT INTO decisions(id,watch_id,thread_id,reply_id,turn_id,input,summary) VALUES (?,'w','t','r','t','{}',?)",
    );
    const at = Date.now() - 60_000;
    const decision = (n: number, outcome: string) =>
      add.run(String(n), JSON.stringify({ outcome, createdAt: new Date(at + n).toISOString() }));
    for (let n = 0; n < 7; n++) decision(n, n < 2 ? "blocked" : "completed");
    await refresh();
    assert.equal(collect().find((i) => i.failureClass === "supervision")?.status, "verified_non_recurring");
    decision(7, "blocked");
    for (let n = 8; n < 12; n++) decision(n, "completed");
    await refresh();
    assert.equal(collect().find((i) => i.failureClass === "supervision")?.status, "detected");
    decision(12, "completed");
    await refresh();
    assert.equal(collect().find((i) => i.failureClass === "supervision")?.status, "verified_non_recurring");
    console.log(
      "PASS persisted supervision decisions: 5 successes close, relapse + 4 reopen, fifth closes again",
    );

    for (let i = 0; i < 3; i++) {
      const existing = new Set(readdirSync(runs));
      const child = spawn(
        path.join(repo, "backend/node_modules/.bin/tsx"),
        [
          "evals/tools/cli.mts",
          "run",
          "--suite",
          "terminal-state",
          "--mode",
          "replay",
          "--skip-ios",
          "--json",
        ],
        {
          cwd: repo,
          env: {
            ...process.env,
            PATH: root + path.delimiter + process.env.PATH,
            REAL_PNPM: pnpm,
            REPLAY_GATE: gate,
          },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      child.stdout.resume();
      const exit = once(child, "exit");
      const deadline = Date.now() + 30_000;
      let name;
      while (!name && Date.now() < deadline && child.exitCode === null) {
        name = readdirSync(runs).find(
          (n) => !existing.has(n) && existsSync(path.join(runs, n, "manifest.json")),
        );
        if (!name) await delay(30);
      }
      assert.ok(name, "native runner did not publish a manifest");
      const m = JSON.parse(readFileSync(path.join(runs, name, "manifest.json"), "utf8"));
      assert.ok(Number.isSafeInteger(m.runnerPid) && m.runnerPid > 0);
      assert.equal(existsSync(path.join(runs, name, "summary.json")), false);
      workers.push({ pid: Number(m.runnerPid), name, exit });
    }
    await refresh();
    const index = new DatabaseSync(path.join(root, "harness-facts/index.sqlite"));
    try {
      const fact = (id: string) =>
        index
          .prepare(
            "SELECT json_extract(body,'$.status') status,signature FROM facts WHERE source='eval' AND id=?",
          )
          .get("runs/" + id);
      for (const w of workers)
        assert.deepEqual([fact(w.name)?.status, fact(w.name)?.signature], ["running", ""]);
      assert.equal(
        collect().some((i) => i.failureClass === "eval"),
        false,
      );
      index.exec(
        "UPDATE facts SET body=json_set(body,'$.status','abandoned_incomplete') WHERE source='eval'",
      );
      assert.equal(collect().find((i) => i.codeOrRule === "abandoned_incomplete")?.occurrences, 3);
      await refresh();
      assert.equal(
        collect().some((i) => i.codeOrRule === "abandoned_incomplete"),
        false,
      );
      const crash = workers[0]!;
      process.kill(crash.pid, "SIGKILL");
      await crash.exit;
      await refresh();
      assert.equal(fact(crash.name)?.status, "abandoned_incomplete");
      // Reproduce the pre-upgrade persisted classification while two real writers are still alive.
      index.exec(
        "UPDATE facts SET body=json_set(body,'$.status','abandoned_incomplete') WHERE source='eval'",
      );
      assert.equal(collect().find((i) => i.codeOrRule === "abandoned_incomplete")?.occurrences, 3);
      await writeFile(gate, "go");
      for (const w of workers.slice(1)) {
        assert.equal((await w.exit)[0], 0);
        assert.ok(JSON.parse(readFileSync(path.join(runs, w.name, "summary.json"), "utf8")).overallPassed);
      }
      await refresh();
      for (const w of workers.slice(1)) assert.equal(fact(w.name)?.status, "completed");
      assert.equal(
        collect().some((i) => i.codeOrRule === "abandoned_incomplete"),
        false,
      );
      console.log(
        "PASS three native replay writers running, killed writer abandoned without file changes, two completed runs remove historical ghost",
      );
    } finally {
      index.close();
    }
  } finally {
    await writeFile(gate, "go");
    await Promise.allSettled(workers.map((w) => w.exit));
    store.close();
    supervision.close();
    if (saved === undefined) delete process.env.RUNWEAVE_EVAL_HOME;
    else process.env.RUNWEAVE_EVAL_HOME = saved;
  }
}
