import { spawnSync } from "node:child_process";

// Run the real tunnel owner, probe and status reporter without loading the desktop shell.
const sharedMonitoring = new URL("../../../packages/shared/src/monitoring/", import.meta.url);
const preload = `
  import { registerHooks } from "node:module";
  const stubs = new Map([
    ["node:child_process", "export const spawn = (...args) => globalThis.spawnSsh(...args);"],
    ["../desktop/config.js", "export const isBetaChannel = false;"],
    ["../desktop/diagnostics.js", "export function logDesktopIncident() {} export function exportDesktopDiagnostics() {}"],
    ["electron", "export const app = { getVersion: () => 'fixture', getAppPath: () => '.' }, BrowserWindow = {}, Notification = {}, clipboard = {}, ipcMain = {};"],
    ["@runweave/config-node", "export const configuration = () => ({ get: () => false }), readInstalledRuntimeBuild = () => null, startLocalRuntimeStatusReporter = () => {};"],
    ["../browser/profile/runtime.js", "export const getTerminalBrowserProfileRuntimeStates = () => [];"],
    ["../desktop/connection-address.js", "export const resolveLocalConnectionAddresses = () => ({ candidates: [] });"],
    ["../tunnels/ipc.js", "export const getTunnelRuntimeSnapshot = () => globalThis.tunnelSnapshot;"],
  ]);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      // Only the backend toolchain is needed to run this script.
      if (specifier === "@runweave/shared/runtime-version" || specifier === "@runweave/shared/runtime-status") {
        return nextResolve("${sharedMonitoring}" + specifier.split("/").pop() + ".ts", context);
      }
      if (context.parentURL?.includes("/electron/src/") && stubs.has(specifier)) {
        return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stubs.get(specifier)) };
      }
      return nextResolve(specifier, context);
    },
  });
`;

const electronSource = new URL("../../../electron/src/", import.meta.url);
const fixture = `
  import { equal, ok } from "node:assert/strict";
  import { EventEmitter } from "node:events";
  import { desktopRuntime } from "${electronSource}desktop/runtime-state.ts";
  import { buildElectronRuntimeStatusReport } from "${electronSource}monitoring/runtime-status.ts";
  import { createTunnelHost } from "${electronSource}tunnels/host-state.ts";
  import { RemoteAccessChannel } from "${electronSource}tunnels/remote-access.ts";
  import { refreshRemoteAccess, stopRemoteAccess } from "${electronSource}tunnels/remote-access-owner.ts";
  import { failure } from "${electronSource}tunnels/runtime-state.ts";
  import { classifySshExitError, remoteFreePort, startSsh } from "${electronSource}tunnels/ssh-process.ts";

  const issue = "rt-status:d1631acfecde4034";
  const relay = { enabled: true, listenAddress: "192.0.2.10", port: 15443 };
  const host = createTunnelHost({
    id: "fixture-remote-access",
    name: "Fixture relay",
    sshTarget: "relay.example.invalid",
    autoConnect: false,
    forwards: [],
    browser: { enabled: false, backendPort: 5001, profileId: "profile-1", approvedBrowserGroupId: null },
    remoteAccess: relay,
  });
  desktopRuntime.packagedBackendState.backendUrl = "http://127.0.0.1:5001";
  host.runtime.state = "ready";
  globalThis.tunnelSnapshot = { config: { hosts: [host.config] }, hosts: [host.runtime] };

  let now = 1_000_000;
  Date.now = () => now;
  let startup = Promise.resolve();
  const stopped = [];
  const exited = new WeakSet();
  RemoteAccessChannel.prototype.start = function () {
    Object.defineProperty(this, "alive", { get: () => !stopped.includes(this) && !exited.has(this) });
    return startup;
  };
  RemoteAccessChannel.prototype.stop = async function () { stopped.push(this); };
  let timeout = false;
  let exitDuringProbe = null;
  globalThis.fetch = async (url) => {
    if (url.endsWith("/health")) return Response.json({ status: "ok", serviceInstanceId: "fixture-backend" });
    if (exitDuringProbe) {
      exited.add(exitDuringProbe);
      exitDuringProbe = null;
    }
    if (timeout) throw new DOMException("Probe timed out", "TimeoutError");
    return new Response(url.split("/").pop());
  };

  function tick(ms = 15_000) {
    now += ms;
    return refreshRemoteAccess(host, () => true, () => {});
  }
  function status() {
    const report = buildElectronRuntimeStatusReport({ companion: null, companionEnabled: false, now });
    const item = report.items.find(item => item.id === "electron.remote-access:" + host.config.id);
    ok(item);
    return item;
  }

  // Verified channels survive two timeouts and are rebuilt on the tick after the third.
  await tick();
  equal(status().state, "healthy");
  const verified = host.remote;
  timeout = true;
  for (let count = 1; count <= 2; count++) {
    await tick();
    equal(host.runtime.remoteAccess.state, "reconnecting");
    equal(status().state, "recovering");
    equal(host.remote, verified);
    equal(stopped.length, 0);
  }
  await tick();
  equal(host.runtime.remoteAccess.state, "reconnecting");
  equal(host.runtime.remoteAccess.error.code, "REMOTE_ACCESS_PROBE_TIMEOUT");
  equal(status().state, "recovering");
  equal(host.runtime.remoteAccess.address, null);
  equal(host.remote, null);
  equal(stopped.length, 1);
  equal(stopped[0], verified);
  equal(host.remoteChecked, 0);
  equal(host.remoteTimeouts, 0);
  timeout = false;
  await tick(5_000);
  equal(status().state, "healthy");
  equal(host.runtime.remoteAccess.error, null);
  equal(host.runtime.remoteAccess.address, host.remote.address);

  // An unverified relay must close on timeout and remain failed during back-off.
  await stopRemoteAccess(host);
  timeout = true;
  await tick();
  equal(host.runtime.remoteAccess.state, "failed");
  equal(host.runtime.remoteAccess.error.code, "REMOTE_ACCESS_PROBE_TIMEOUT");
  equal(host.remote, null);
  equal(stopped.length, 3);
  equal(status().state, "unhealthy");
  await tick(10_000);
  equal(host.remote, null);
  equal(status().state, "unhealthy");

  // Sample the next attempt while SSH is still starting, before it has a new result.
  const ssh = Promise.withResolvers();
  startup = ssh.promise;
  const retry = tick(5_000);
  ok(host.remoteBusy && host.remote);
  now += 23_000;
  const duringRetry = status();
  equal(duringRetry.summary, "健康探测超时，正在重新检查");
  equal(host.runtime.remoteAccess.address, null);
  ssh.reject(new Error("SSH_TIMEOUT: SSH 连接超时"));
  await retry;
  equal(status().state, "unhealthy");
  equal(host.runtime.remoteAccess.error.code, "SSH_TIMEOUT");
  equal(host.remote, null);

  startup = Promise.resolve();
  timeout = false;
  await tick();
  equal(status().state, "healthy");
  equal(host.runtime.remoteAccess.error, null);
  equal(duringRetry.state, "recovering");

  // If a verified channel's SSH exits while the health probe times out, close it
  // immediately and keep status recovering so the next 5 s tick rebuilds it.
  const midProbeChannel = host.remote;
  ok(midProbeChannel);
  timeout = true;
  exitDuringProbe = midProbeChannel;
  await tick();
  const afterMidProbeExit = status();
  equal(afterMidProbeExit.summary, "健康探测超时，正在重新检查");
  equal(host.runtime.remoteAccess.error.code, "REMOTE_ACCESS_PROBE_TIMEOUT");
  equal(host.runtime.remoteAccess.address, null);
  equal(host.remote, null);
  equal(stopped.at(-1), midProbeChannel);

  equal(host.runtime.remoteAccess.state, "reconnecting");
  equal(afterMidProbeExit.state, "recovering");
  equal(host.remoteChecked, 0);
  equal(host.remoteTimeouts, 0);
  timeout = false;
  await tick(5_000);
  equal(status().state, "healthy");
  equal(host.runtime.remoteAccess.error, null);
  equal(host.runtime.remoteAccess.address, host.remote.address);

  // External SSH authentication failures (e.g. expired Kerberos/GSSAPI tickets)
  // require user credential renewal (kinit) and must be reported as blocked, not unhealthy.
  const diagnostic = "user@relay.example.invalid: Permission denied (gssapi-with-mic).";
  const gssapiError = classifySshExitError(diagnostic);
  const expectedAuthSummary = gssapiError.slice(gssapiError.indexOf(": ") + 2);
  // Node can deliver the final stderr chunk after exit but before close.
  globalThis.spawnSsh = (command) => {
    equal(command, "ssh");
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => false,
      exitCode: null, signalCode: null,
    });
    queueMicrotask(() => {
      child.exitCode = 255;
      child.emit("exit", 255, null);
      setImmediate(() => {
        child.stderr.emit("data", Buffer.from(diagnostic));
        child.emit("close", 255, null);
      });
    });
    return child;
  };
  await stopRemoteAccess(host);
  startup = remoteFreePort(host.config.sshTarget);
  await tick();
  const childRuntime = host.runtime.remoteAccess;
  equal(host.remote, null);
  const childAuthStatus = status();

  // Host-level SSH authentication failures surfaced by TunnelManager.connect
  // carry the same SSH auth error code and must also project as blocked.
  host.runtime.state = "failed";
  host.runtime.error = await startSsh(host.config.sshTarget).ready.catch(failure);
  host.runtime.remoteAccess = { state: "waiting", error: null, address: null, checkedAt: null };
  const hostAuthStatus = status();

  if (childAuthStatus.state === "unhealthy" || hostAuthStatus.state === "unhealthy") {
    console.log("REPRO_FAILED:" + issue + ":unhealthy");
    process.exitCode = 42;
  } else {
    equal(childRuntime.state, "needs_auth");
    equal(childRuntime.error.code, "SSH_GSSAPI_AUTH_FAILED");
    equal(host.runtime.error.code, "SSH_GSSAPI_AUTH_FAILED");
    ok(expectedAuthSummary.includes("kinit"));
    equal(childAuthStatus.summary, expectedAuthSummary);
    equal(hostAuthStatus.summary, expectedAuthSummary);
    equal(childAuthStatus.state, "blocked");
    equal(hostAuthStatus.state, "blocked");

    // Non-auth host failures must still report unhealthy.
    host.runtime.state = "failed";
    host.runtime.error = { code: "SSH_DISCONNECTED", message: "服务器不可达或连接中断，请检查网络、VPN 和 SSH 配置" };
    equal(status().state, "unhealthy");

    // Once credentials are renewed and the host reconnects, the relay recovers to healthy.
    host.runtime.state = "ready";
    host.runtime.error = null;
    host.runtime.remoteAccess = { state: "waiting", error: null, address: null, checkedAt: null };
    startup = Promise.resolve();
    timeout = false;
    await tick();
    equal(status().state, "healthy");
    equal(host.runtime.remoteAccess.error, null);
    equal(host.runtime.remoteAccess.address, host.remote.address);
    console.log("REPRO_PASSED:" + issue);
  }
`;

const result = spawnSync(process.execPath, [
  ...process.execArgv,
  "--import", `data:text/javascript,${encodeURIComponent(preload)}`,
  "--input-type=module", "-",
], { input: fixture, stdio: ["pipe", "inherit", "inherit"] });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
