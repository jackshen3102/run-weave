import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  rotateAppBackups,
  validateStableAppBackupPath,
  validateUpdateTargetIsolation,
} from "./core.mjs";
import { rollbackStableRelease } from "./rollback-stable.mjs";

export const rollbackCases = [
  {
    name: "stable app backup path validation enforces sibling rollback prefix",
    run() {
      assert.doesNotThrow(() =>
        validateStableAppBackupPath(
          "/Applications/Runweave.app",
          "/Applications/.Runweave.app.rollback-dep-20261210",
        ),
      );
      assert.doesNotThrow(() =>
        validateUpdateTargetIsolation({
          appBackupPath: "/Applications/.Runweave.app.rollback-dep1",
          appName: "Runweave",
          appPath: "/Applications/Runweave.app",
          appServerHome: "/tmp/app-server",
          channel: "stable",
          electronBuilderConfig: "electron-builder.local-updates.yml",
          runtimeHome: "/tmp/runtime",
          statePath: "/tmp/state.json",
        }),
      );
      for (const badPath of [
        "/tmp/.Runweave.app.rollback-dep1",
        "/Applications/Runweave.app.rollback-dep1",
        "/Applications/.Other.app.rollback-dep1",
        "/Applications/.Runweave.app.rollback-",
        "/Applications/.Runweave.app.rollback-../escape",
      ]) {
        assert.throws(
          () => validateStableAppBackupPath("/Applications/Runweave.app", badPath),
          /Refusing Stable update: app backup path/,
        );
      }
    },
  },
  {
    name: "rotateAppBackups keeps latest 2 matching rollback siblings and preserves unrelated files",
    async run() {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rw-backup-rotate-"));
      try {
        const b1 = path.join(dir, ".Runweave.app.rollback-001");
        const b2 = path.join(dir, ".Runweave.app.rollback-002");
        const b3 = path.join(dir, ".Runweave.app.rollback-003");
        const b4 = path.join(dir, ".Runweave.app.rollback-004");
        const unrelated = path.join(dir, "Runweave.app");
        for (const [idx, target] of [b1, b2, b3, b4].entries()) {
          await fs.mkdir(target, { recursive: true });
          const ts = new Date(Date.now() - (4 - idx) * 10_000);
          await fs.utimes(target, ts, ts);
        }
        await fs.mkdir(unrelated, { recursive: true });

        const result = await rotateAppBackups(b4, 2);
        assert.deepEqual(result.kept, [b4, b3]);
        assert.deepEqual(result.removed.sort(), [b1, b2].sort());
        assert.equal(existsSync(b4), true);
        assert.equal(existsSync(b3), true);
        assert.equal(existsSync(b2), false);
        assert.equal(existsSync(b1), false);
        assert.equal(existsSync(unrelated), true);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: "rollbackStableRelease restores runtime, app swap, app-server, and state atomically",
    async run() {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "rw-rollback-stable-"));
      try {
        const runtimeCurrent = path.join(dir, "runtime", "current.json");
        const appServerCurrent = path.join(dir, "app-server", "runtime", "current.json");
        const statePath = path.join(dir, "RunweaveLocalUpdate", "state.json");
        const appPath = path.join(dir, "Runweave.app");
        const appBackupPath = path.join(dir, ".Runweave.app.rollback-dep-42");

        await fs.mkdir(path.dirname(runtimeCurrent), { recursive: true });
        await fs.mkdir(path.dirname(appServerCurrent), { recursive: true });
        await fs.mkdir(path.dirname(statePath), { recursive: true });
        await fs.mkdir(path.join(appPath, "Contents"), { recursive: true });
        await fs.mkdir(path.join(appBackupPath, "Contents"), { recursive: true });

        await fs.writeFile(runtimeCurrent, JSON.stringify({ releaseId: "bad-rt" }));
        await fs.writeFile(appServerCurrent, JSON.stringify({ releaseId: "bad-as" }));
        await fs.writeFile(statePath, JSON.stringify({ gitHead: "badbadbad" }));
        await fs.writeFile(path.join(appPath, "Contents", "marker.txt"), "broken-new-app");
        await fs.writeFile(path.join(appBackupPath, "Contents", "marker.txt"), "good-prev-app");

        const anchor = {
          deploymentId: "dep-42",
          capturedAt: new Date().toISOString(),
          updateMode: "app",
          previousGitHead: "good11111111",
          statePath,
          previousStateJson: { gitHead: "good11111111", mode: "app" },
          desktopRuntimeCurrentPath: runtimeCurrent,
          desktopRuntimeCurrentJson: JSON.stringify({ releaseId: "good-rt" }),
          desktopRuntimeReleaseExists: true,
          desktopAppPath: appPath,
          desktopAppBackupPath: appBackupPath,
          appServerCurrentPath: appServerCurrent,
          appServerCurrentJson: JSON.stringify({ releaseId: "good-as" }),
          appServerHome: path.join(dir, "app-server"),
          cliPrefix: null,
          cliVersion: null,
          cliReleasePath: null,
          cliTarballPath: null,
        };

        const dry = await rollbackStableRelease(anchor, {
          dryRun: true,
          skipRestart: true,
          skipHealth: true,
        });
        assert.equal(dry.rolledBack, false);
        assert.equal(dry.dryRun, true);
        assert.deepEqual(dry.restoredComponents, [
          "desktop-runtime",
          "desktop-app",
          "app-server",
          "update-state",
        ]);
        assert.equal(
          await fs.readFile(path.join(appPath, "Contents", "marker.txt"), "utf8"),
          "broken-new-app",
        );

        const anchorFile = path.join(dir, "anchor.json");
        await fs.writeFile(anchorFile, JSON.stringify(anchor, null, 2));
        const cliRun = spawnSync(
          process.execPath,
          [
            "./scripts/update/rollback-stable.mjs",
            "--anchor",
            anchorFile,
            "--skip-restart",
            "--skip-health",
          ],
          { cwd: process.cwd(), encoding: "utf8" },
        );
        assert.equal(cliRun.status, 0, cliRun.stderr);
        const summary = JSON.parse(cliRun.stdout);
        assert.equal(summary.rolledBack, true);
        assert.equal(summary.previousGitHead, "good11111111");
        assert.deepEqual(summary.restoredComponents, [
          "desktop-runtime",
          "desktop-app",
          "app-server",
          "update-state",
        ]);
        assert.deepEqual(
          JSON.parse(await fs.readFile(runtimeCurrent, "utf8")),
          { releaseId: "good-rt" },
        );
        assert.deepEqual(
          JSON.parse(await fs.readFile(appServerCurrent, "utf8")),
          { releaseId: "good-as" },
        );
        assert.deepEqual(JSON.parse(await fs.readFile(statePath, "utf8")), {
          gitHead: "good11111111",
          mode: "app",
        });
        assert.equal(
          await fs.readFile(path.join(appPath, "Contents", "marker.txt"), "utf8"),
          "good-prev-app",
        );
        assert.equal(existsSync(appBackupPath), false);

        // Also test removing newly added runtime current.json when anchor had null
        const removeResult = await rollbackStableRelease(
          {
            ...anchor,
            updateMode: "runtime",
            desktopRuntimeCurrentJson: null,
            appServerCurrentJson: undefined,
            previousStateJson: undefined,
          },
          { skipRestart: true, skipHealth: true },
        );
        assert.deepEqual(removeResult.restoredComponents, ["desktop-runtime"]);
        assert.equal(existsSync(runtimeCurrent), false);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  },
];
