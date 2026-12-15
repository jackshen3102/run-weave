import { equal, ok } from "node:assert/strict";
import { createTunnelHost } from "../../../electron/src/tunnels/host-state.js";
import { RemoteDesktopChannel } from "../../../electron/src/tunnels/remote-desktop-channel.js";
import { refreshRemoteDesktop } from "../../../electron/src/tunnels/remote-desktop-owner.js";

const issue = "rt-status:6fc50a2c0d179c1b";
const timeout = "REMOTE_DESKTOP_TIMEOUT: RemoteDesk 连接检查超时";
const unavailable = "REMOTE_DESKTOP_UNAVAILABLE: 无法连接 RemoteDesk，请检查共享服务与网络";
const relay = {
  enabled: true,
  listenAddress: "10.123.45.10",
  port: 15446,
  localAddress: "10.123.45.20",
  localPort: 15447,
  certificateFingerprint: "0".repeat(64),
};

// Let the owner create and replace channels normally, without opening SSH or TLS sockets.
let now = 1_000_000;
Date.now = () => now;
let probeError: string | undefined;
let exitDuringProbe = false;
const stopped: RemoteDesktopChannel[] = [];
RemoteDesktopChannel.prototype.start = async function () {
  let alive = true;
  Object.defineProperty(this, "alive", { get: () => alive });
  this.verify = async () => {
    ok(alive);
    if (exitDuringProbe) alive = false;
    if (probeError) throw new Error(probeError);
  };
  this.stop = async () => {
    alive = false;
    stopped.push(this);
  };
};

const host = createTunnelHost({
  id: "fixture-remote-desktop",
  name: "Fixture RemoteDesk",
  sshTarget: "relay.example.invalid",
  autoConnect: false,
  forwards: [],
  browser: { enabled: false, backendPort: 5001, profileId: "profile-1", approvedBrowserGroupId: null },
  remoteDesktop: relay,
});
host.runtime.state = "ready";

async function refresh(error?: string, ms = 15_000) {
  probeError = error;
  now += ms;
  await refreshRemoteDesktop(host, () => true, () => {});
  const remote = host.runtime.remoteDesktop;
  ok(remote);
  return remote;
}

async function expectRebuild(probeError: string) {
  const channel = host.remoteDesktop;
  ok(channel);
  const remote = await refresh(probeError);
  equal(host.runtime.state, "ready");
  equal(`${remote.error?.code}: ${remote.error?.message}`, probeError);
  equal(remote.address, null);
  equal(host.remoteDesktop, null);
  equal(stopped.at(-1), channel);
  // The Electron reporter maps a failed RemoteDesk child on a ready SSH host to unhealthy.
  if (remote.state === "failed") {
    console.log(`REPRO_FAILED:${issue}:unhealthy`);
    process.exit(42);
  }
  equal(remote.state, "reconnecting");
  equal(host.remoteDesktopTimeouts, 0);
  equal(host.remoteDesktopChecked, 0); // Eligible on the next manager tick.
}

// A verified channel tolerates the first two consecutive probe timeouts.
equal((await refresh()).state, "ready");
equal((await refresh(timeout)).state, "reconnecting");
equal((await refresh(timeout)).state, "reconnecting");
equal(stopped.length, 0);

// The third timeout closes the verified channel so the owner can rebuild it.
await expectRebuild(timeout);

// A freshly built channel that verifies returns to ready.
const rebuilt = await refresh(undefined, 5_000);
equal(rebuilt.state, "ready");
equal(rebuilt.error, null);
equal(rebuilt.address, `${relay.listenAddress}:${relay.port}`);

// The relay's SSH process can exit while the TLS probe is waiting for a response.
exitDuringProbe = true;
await expectRebuild(timeout);
exitDuringProbe = false;

// A freshly built channel that never verified still reports genuine timeouts as failed.
const fresh = await refresh(timeout, 5_000);
equal(fresh.state, "failed");
equal(fresh.error?.code, "REMOTE_DESKTOP_TIMEOUT");
equal(host.remoteDesktop, null);
equal(stopped.length, 3);
ok(host.remoteDesktopChecked > 0);

// A socket error on a verified relay should trigger one prompt rebuild.
equal((await refresh()).state, "ready");
await expectRebuild(unavailable);

const recovered = await refresh(undefined, 5_000);
equal(recovered.state, "ready");
equal(recovered.error, null);
equal(recovered.address, rebuilt.address);

// A repeated socket error on the replacement must surface and respect back-off.
await expectRebuild(unavailable);
const persistent = await refresh(unavailable, 5_000);
equal(persistent.state, "failed");
equal(persistent.error?.code, "REMOTE_DESKTOP_UNAVAILABLE");
equal(host.remoteDesktop, null);
equal(await refresh(undefined, 5_000), persistent);

// A certificate mismatch is never eligible for expedited recovery.
equal((await refresh()).state, "ready");
const mismatch = await refresh("REMOTE_DESKTOP_IDENTITY_MISMATCH: Invalid certificate");
equal(mismatch.state, "failed");
equal(host.remoteDesktop, null);
ok(host.remoteDesktopChecked > 0);

console.log(`REPRO_PASSED:${issue}`);
