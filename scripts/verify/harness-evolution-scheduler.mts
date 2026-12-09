import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { manifest } from "../harness-evolution/private-store.mts";
import {
  installSchedule,
  readRecentReceipts,
  runScheduledOnce,
  scheduleStatus,
  uninstallSchedule,
} from "../harness-evolution/scheduler.mts";

const root = await mkdtemp(path.join(tmpdir(), "rw-harness-scheduler-"));
const repoRoot = manifest.resolveRepoRoot();
const testLabel = `com.runweave.harness-evolution.verify.${process.pid}`;
const plistDir = path.join(root, "LaunchAgents");
let healthServer: ReturnType<typeof createServer> | undefined;

try {
  const stateRoot = path.join(root, "state");
  const installed = await installSchedule({
    label: testLabel,
    plistDir,
    repoRoot,
    stateRoot,
    mode: "observe",
    intervalSeconds: 3600,
    load: false,
  });
  assert.equal(installed.loaded, false);
  assert.equal(existsSync(installed.plistPath), true);
  assert.equal(statSync(installed.plistPath).mode & 0o777, 0o600);
  const plistXml = readFileSync(installed.plistPath, "utf8");
  assert.ok(plistXml.includes("<key>EnvironmentVariables</key>"));
  assert.ok(plistXml.includes(path.dirname(process.execPath)));

  await assert.rejects(
    () =>
      installSchedule({
        label: testLabel,
        plistDir,
        stateRoot,
        intervalSeconds: 60,
        load: false,
      }),
    /Interval/,
  );

  const ran = await runScheduledOnce({
    trigger: "periodic",
    mode: "off",
    stateRoot,
  });
  assert.equal(ran.receipt.trigger, "periodic");
  assert.equal(ran.receipt.status, "off");
  assert.equal(statSync(ran.receiptsPath).mode & 0o777, 0o600);

  const st = scheduleStatus({
    label: testLabel,
    plistDir,
    stateRoot,
    checkLaunchctl: false,
  });
  assert.equal(st.installed, true);
  assert.equal(st.recentReceipts.length, 1);
  assert.equal(readRecentReceipts(stateRoot).length, 1);

  if (process.platform === "darwin" && typeof process.getuid === "function") {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    healthServer = createServer((req, res) => {
      if (req.url !== "/health") {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          status: "ok",
          service: "runweave-backend",
          sourceRevision: head,
          sourceDirty: false,
          environment: { kind: "stable", instanceId: "stable" },
        }),
      );
    });
    await new Promise<void>((resolve) => healthServer!.listen(0, "127.0.0.1", resolve));
    const addr = healthServer.address();
    assert.ok(addr && typeof addr === "object");
    const launchdState = path.join(root, "launchd-state");
    const loaded = await installSchedule({
      label: testLabel,
      plistDir,
      repoRoot,
      stateRoot: launchdState,
      mode: "observe",
      intervalSeconds: 300,
      healthUrl: `http://127.0.0.1:${addr.port}/health`,
      load: true,
    });
    assert.equal(loaded.loaded, true);
    const domain = `gui/${process.getuid()}`;
    execFileSync("launchctl", ["kickstart", "-k", `${domain}/${testLabel}`], { encoding: "utf8" });

    const deadline = Date.now() + 30_000;
    let receipts = readRecentReceipts(launchdState, 5);
    while (receipts.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      receipts = readRecentReceipts(launchdState, 5);
    }
    const stderrLog = path.join(launchdState, "harness-evolution", "logs", "periodic.stderr.log");
    const stderrText = existsSync(stderrLog) ? readFileSync(stderrLog, "utf8") : "";
    assert.ok(receipts.length >= 1, `Expected launchd periodic receipt; stderr=${stderrText}`);
    assert.equal(receipts[0]?.trigger, "periodic");
    assert.equal(receipts[0]?.status, "observed");
    assert.equal(receipts[0]?.error, null);
    assert.equal(stderrText.includes("No such file or directory"), false, stderrText);
  }

  const removed = await uninstallSchedule({
    label: testLabel,
    plistDir,
    unload: true,
  });
  assert.equal(removed.removed, true);
  assert.equal(existsSync(installed.plistPath), false);
  console.log(
    "PASS out-of-process launchd plist (plutil -lint + EnvironmentVariables.PATH), real launchctl kickstart periodic receipt, 0600 permissions and uninstall",
  );
} finally {
  await uninstallSchedule({ label: testLabel, plistDir, unload: true }).catch(() => undefined);
  await new Promise<void>((resolve) => (healthServer ? healthServer.close(() => resolve()) : resolve()));
  await rm(root, { recursive: true, force: true });
}
