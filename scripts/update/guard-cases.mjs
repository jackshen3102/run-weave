import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { publishComponentArtifact } from "../release/component-artifact.mjs";
import { tsxImport, writeVerificationConfiguration } from "../verify/recovery/configuration.mjs";
import { parseRunweaveUpdateArgs } from "./core.mjs";
import {
  DEFERRED_BUSY_EXIT_CODE,
  DesktopUpdateDeferredError,
  acquireDesktopUpdateLock,
  assertNoActiveScheduledRuns,
} from "./scheduled-task-guard.mjs";
import { createDesktopLaunchEnv } from "./system.mjs";

// Keep login profiles and global rw installs out of the fixture's command lookup.
async function createFixtureShell(root) {
  const shell = path.join(root, "fixture-shell");
  await fs.writeFile(
    shell,
    '#!/bin/sh\nPATH="$HOME/bin" exec /bin/sh -c "$2"\n',
    { mode: 0o755 },
  );
  return shell;
}

export const guardCases = [
  {
    name: "Stable plans with the configured App Server home and rejects a conflicting override before installation",
    async run() {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rw-update-home-")));
      try {
        const home = path.join(root, "custom-server");
        await writeVerificationConfiguration(root, { "appServer.stateDirectory": home }, "stable");
        const shell = await createFixtureShell(root);
        const plan = (...args) => spawnSync(process.execPath, [
          "--import", tsxImport, "scripts/verify/recovery/bootstrap.mjs",
          root, process.cwd(), path.resolve("scripts/update/index.mjs"),
          "--dry-run", "--instance", "stable", "--config-dir", root, ...args,
        ], {
          encoding: "utf8",
          env: {
            HOME: root, SHELL: shell,
            PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
            npm_config_prefix: path.join(root, "npm"),
          },
        });
        const result = plan();
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.split("\n").includes(`[runweave-update] app-server home: ${home}`));
        const conflict = plan("--app-server-home", path.join(root, "app-server"));
        assert.equal(conflict.status, 1);
        assert.match(conflict.stderr, /CONFIG_APP_SERVER_ROOT_MISMATCH/);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  },
  {
    name: "Stable accepts a registered standalone rw without trusting modified or conflicting commands",
    async run() {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "rw-cli-")));
      const bin = path.join(root, "bin");
      const prefix = path.join(root, "npm");
      let shell;
      const probe = (registry = root) => spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { planCliUpdate } from "./scripts/update/cli.mjs";
        const plan = await planCliUpdate({ sourceRoot: process.cwd(), channel: "stable" });
        console.log(JSON.stringify(plan));
      `], {
        encoding: "utf8",
        env: {
          HOME: root,
          SHELL: shell,
          PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
          npm_config_prefix: prefix,
          RUNWEAVE_COMPONENT_RELEASE_REGISTRY: registry,
        },
      });
      try {
        shell = await createFixtureShell(root);
        const directory = path.join(root, "bundle");
        await fs.mkdir(directory);
        await fs.copyFile(import.meta.filename, path.join(directory, "index.js"));
        const { version } = await publishComponentArtifact({
          component: "cli-node",
          packageDirectory: path.resolve("packages/runweave-cli"),
          roots: [{ name: "cli", directory }],
          metadataFile: path.join(directory, "build-info.json"),
          registryRoot: root,
        });
        const target = path.join(root, "share", "runweave-cli", version);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.rename(directory, target);
        const entry = path.join(target, "index.js");
        await fs.chmod(entry, 0o755);
        await fs.mkdir(bin);
        const commandPath = path.join(bin, "rw");
        await fs.symlink(entry, commandPath);
        const result = probe();
        assert.equal(result.status, 0, result.stderr);
        const plan = JSON.parse(result.stdout);
        assert.equal(plan.action, "sync");
        assert.equal(plan.commandPath, path.join(prefix, "bin", "rw"));
        assert.deepEqual(plan.shellCommand, { kind: "standalone", commandPath, version });
        const rejected = /outside the active npm global package/;
        assert.match(probe(path.join(root, "empty")).stderr, rejected);
        await fs.mkdir(path.join(prefix, "bin"), { recursive: true });
        await fs.symlink(entry, plan.commandPath);
        assert.match(probe().stderr, rejected);
        await fs.unlink(plan.commandPath);
        await fs.truncate(entry);
        assert.match(probe().stderr, rejected);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  },
  {
    name: "desktop launch env strips npm and Electron node-mode variables",
    run() {
      const prevNodeMode = process.env.ELECTRON_RUN_AS_NODE;
      const prevDist = process.env.FRONTEND_DIST_DIR;
      const prevNpm = process.env.npm_config_user_agent;
      process.env.ELECTRON_RUN_AS_NODE = "1";
      process.env.FRONTEND_DIST_DIR = "/tmp/dist";
      process.env.npm_config_user_agent = "pnpm";
      try {
        const clean = createDesktopLaunchEnv();
        assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
        assert.equal(clean.FRONTEND_DIST_DIR, undefined);
        assert.equal(clean.npm_config_user_agent, undefined);
      } finally {
        if (prevNodeMode === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
        else process.env.ELECTRON_RUN_AS_NODE = prevNodeMode;
        if (prevDist === undefined) delete process.env.FRONTEND_DIST_DIR;
        else process.env.FRONTEND_DIST_DIR = prevDist;
        if (prevNpm === undefined) delete process.env.npm_config_user_agent;
        else process.env.npm_config_user_agent = prevNpm;
      }
    },
  },
  {
    name: "scheduled task guard allows restart-safe tmux leases and blocks non-restartable runs",
    async run() {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rw-update-guard-"));
      const dbPath = path.join(dir, "scheduled-tasks.sqlite");
      const execSql = (sql) => {
        const res = spawnSync("/usr/bin/sqlite3", [dbPath, sql], {
          encoding: "utf8",
        });
        assert.equal(res.status, 0, res.stderr);
      };
      try {
        execSql(`
          CREATE TABLE scheduled_runs (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            owner_id TEXT,
            owner_pid INTEGER,
            payload_json TEXT NOT NULL
          );
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('completed-1', 'completed', NULL, '{"id":"completed-1"}'),
            ('terminal-safe', 'running', 'owner-1', '{"id":"terminal-safe","executionLease":{"kind":"quick-input-terminal","survivesRestart":true}}');
        `);
        await assert.doesNotReject(() => assertNoActiveScheduledRuns(dbPath));

        execSql(`
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('queued-1', 'queued', NULL, '{"id":"queued-1"}');
        `);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath),
          /queued-1:queued/,
        );
        execSql(`DELETE FROM scheduled_runs WHERE id = 'queued-1';`);

        execSql(`
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('waiting-backoff', 'waiting', NULL, '{"id":"waiting-backoff"}');
        `);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath),
          /waiting-backoff:waiting/,
        );
        execSql(`DELETE FROM scheduled_runs WHERE id = 'waiting-backoff';`);

        execSql(`
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('headless-running', 'running', 'owner-1', '{"id":"headless-running","executionLease":null}');
        `);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath),
          /headless-running:running/,
        );

        execSql(`DELETE FROM scheduled_runs WHERE id = 'headless-running';`);
        execSql(`
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('stopping-run', 'stopping', 'owner-1', '{"id":"stopping-run","executionLease":{"kind":"quick-input-terminal","survivesRestart":true}}');
        `);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath),
          /stopping-run:stopping/,
        );
        execSql(`
          DELETE FROM scheduled_runs WHERE id = 'stopping-run';
          INSERT INTO scheduled_runs (id, status, owner_id, owner_pid, payload_json) VALUES
            ('exited-stop', 'stopping', 'owner-1', 2147483647, '{"terminalBinding":{"error":"provider_stop_unconfirmed"}}');
        `);
        await assert.doesNotReject(() => assertNoActiveScheduledRuns(dbPath));
        execSql(`UPDATE scheduled_runs SET owner_pid = ${process.pid} WHERE id = 'exited-stop';`);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath),
          /exited-stop:stopping/,
        );
        execSql(`
          DELETE FROM scheduled_runs WHERE id = 'exited-stop';
          INSERT INTO scheduled_runs (id, status, owner_id, owner_pid, payload_json) VALUES
            ('exited-qi-stop', 'stopping', 'owner-1', 2147483647, '{"terminalBinding":{"error":"provider_stop_unconfirmed"},"executionLease":{"kind":"quick-input-terminal","survivesRestart":true}}');
        `);
        await assert.doesNotReject(() => assertNoActiveScheduledRuns(dbPath));
        execSql(`UPDATE scheduled_runs SET owner_pid = ${process.pid} WHERE id = 'exited-qi-stop';`);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath),
          /exited-qi-stop:stopping/,
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "desktop update lock rejects concurrent live owner and recovers stale dead lock",
    async run() {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rw-update-lock-"));
      const lockPath = path.join(dir, "update.lock");
      try {
        const stalePayload = JSON.stringify({
          pid: 2_147_483_647,
          startedAt: "Thu Jan  1 00:00:00 1970",
          acquiredAt: new Date().toISOString(),
        });
        await fs.writeFile(lockPath, `${stalePayload}\n`, { mode: 0o600 });

        const lock = await acquireDesktopUpdateLock(lockPath);
        await assert.rejects(
          () => acquireDesktopUpdateLock(lockPath),
          /another Runweave update is already running/,
        );
        await lock.release();

        const second = await acquireDesktopUpdateLock(lockPath);
        await second.release();
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "argument parser handles exclude-run-id, wait-drain-seconds, and app-backup-path",
    run() {
      const parsed = parseRunweaveUpdateArgs([
        "--exclude-run-id",
        "run-trigger-1",
        "--wait-drain-seconds=60",
        "--app-backup-path",
        "/Applications/.Runweave.app.rollback-dep1",
      ]);
      assert.equal(parsed.excludeRunId, "run-trigger-1");
      assert.equal(parsed.waitDrainSeconds, 60);
      assert.equal(
        parsed.appBackupPath,
        "/Applications/.Runweave.app.rollback-dep1",
      );

      const inline = parseRunweaveUpdateArgs([
        "--exclude-run-id=run-trigger-2",
        "--wait-drain-seconds",
        "0",
        "--app-backup-path=/Applications/.Runweave.app.rollback-dep2",
      ]);
      assert.equal(inline.excludeRunId, "run-trigger-2");
      assert.equal(inline.waitDrainSeconds, 0);
      assert.equal(
        inline.appBackupPath,
        "/Applications/.Runweave.app.rollback-dep2",
      );

      assert.throws(
        () => parseRunweaveUpdateArgs(["--wait-drain-seconds", "-5"]),
        /non-negative integer/,
      );
      assert.throws(
        () => parseRunweaveUpdateArgs(["--wait-drain-seconds=abc"]),
        /non-negative integer/,
      );
      assert.throws(
        () => parseRunweaveUpdateArgs(["--exclude-run-id="]),
        /requires a value/,
      );
    },
  },
  {
    name: "scheduled task guard honors excludeRunId without bypassing other runs or command_runs",
    async run() {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rw-update-exclude-"));
      const dbPath = path.join(dir, "scheduled-tasks.sqlite");
      const execSql = (sql) => {
        const res = spawnSync("/usr/bin/sqlite3", [dbPath, sql], {
          encoding: "utf8",
        });
        assert.equal(res.status, 0, res.stderr);
      };
      try {
        execSql(`
          CREATE TABLE scheduled_runs (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            owner_id TEXT,
            owner_pid INTEGER,
            payload_json TEXT NOT NULL
          );
          CREATE TABLE command_runs (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL
          );
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('trigger-run', 'running', 'owner-1', '{"id":"trigger-run","executionLease":null}');
        `);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath),
          (error) => {
            assert.ok(error instanceof DesktopUpdateDeferredError);
            assert.equal(error.exitCode, DEFERRED_BUSY_EXIT_CODE);
            assert.equal(error.code, "deferred_busy");
            assert.match(error.message, /trigger-run:running/);
            return true;
          },
        );
        await assert.doesNotReject(() =>
          assertNoActiveScheduledRuns(dbPath, { excludeRunId: "trigger-run" }),
        );

        execSql(`
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('other-run', 'running', 'owner-2', '{"id":"other-run","executionLease":null}');
        `);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath, { excludeRunId: "trigger-run" }),
          (error) => {
            assert.ok(error instanceof DesktopUpdateDeferredError);
            assert.equal(error.exitCode, 75);
            assert.match(error.message, /other-run:running/);
            return true;
          },
        );

        execSql(`DELETE FROM scheduled_runs WHERE id = 'other-run';`);
        execSql(`INSERT INTO command_runs (id, status) VALUES ('trigger-run', 'running');`);
        await assert.rejects(
          () => assertNoActiveScheduledRuns(dbPath, { excludeRunId: "trigger-run" }),
          (error) => {
            assert.ok(error instanceof DesktopUpdateDeferredError);
            assert.equal(error.exitCode, 75);
            assert.equal(error.blockerKind, "command_runs");
            assert.match(error.message, /trigger-run:running/);
            return true;
          },
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "scheduled task guard waits for drain and exits 75 when timeout expires",
    async run() {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rw-update-drain-"));
      const dbPath = path.join(dir, "scheduled-tasks.sqlite");
      const execSql = (sql) => {
        const res = spawnSync("/usr/bin/sqlite3", [dbPath, sql], {
          encoding: "utf8",
        });
        assert.equal(res.status, 0, res.stderr);
      };
      try {
        execSql(`
          CREATE TABLE scheduled_runs (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            owner_id TEXT,
            owner_pid INTEGER,
            payload_json TEXT NOT NULL
          );
          INSERT INTO scheduled_runs (id, status, owner_id, payload_json) VALUES
            ('draining-run', 'running', 'owner-1', '{"id":"draining-run","executionLease":null}');
        `);
        const timer = setTimeout(() => {
          execSql(`UPDATE scheduled_runs SET status = 'completed' WHERE id = 'draining-run';`);
        }, 120);
        try {
          await assert.doesNotReject(() =>
            assertNoActiveScheduledRuns(dbPath, {
              waitDrainSeconds: 2,
              pollIntervalMs: 40,
            }),
          );
        } finally {
          clearTimeout(timer);
        }

        execSql(`UPDATE scheduled_runs SET status = 'running' WHERE id = 'draining-run';`);
        await assert.rejects(
          () =>
            assertNoActiveScheduledRuns(dbPath, {
              waitDrainSeconds: 1,
              pollIntervalMs: 50,
            }),
          (error) => {
            assert.ok(error instanceof DesktopUpdateDeferredError);
            assert.equal(error.exitCode, 75);
            assert.equal(error.code, "deferred_busy");
            return true;
          },
        );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  },
];
