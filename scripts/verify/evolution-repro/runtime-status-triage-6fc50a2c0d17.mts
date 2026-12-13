import { equal, ok } from "node:assert/strict";
import { createTunnelHost } from "../../../electron/src/tunnels/host-state.js";
import { RemoteDesktopChannel } from "../../../electron/src/tunnels/remote-desktop-channel.js";
import { refreshRemoteDesktop } from "../../../electron/src/tunnels/remote-desktop-owner.js";

const issue = "rt-status:6fc50a2c0d179c1b";
const timeout = "REMOTE_DESKTOP_TIMEOUT: RemoteDesk 连接检查超时";
const relay = {
  enabled: true,
  listenAddress: "10.123.45.10",
  port: 15446,
  localAddress: "10.123.45.20",
  localPort: 15447,
  certificateFingerprint: "0".repeat(64),
};

// Supply probe outcomes while exercising the production owner and its status transitions.
class FixtureChannel extends RemoteDesktopChannel {
  probeError: string | undefined;
  exitDuringProbe = false;
  private sshExited = false;
  stops = 0;

  override get alive() {
    return !this.sshExited && this.stops === 0;
  }

  override async verify() {
    ok(this.alive);
    if (this.exitDuringProbe) this.sshExited = true;
    if (this.probeError) throw new Error(this.probeError);
  }

  override async stop() {
    this.stops += 1;
  }
}

const host = createTunnelHost({
  id: "fixture-remote-desktop",
  name: "Fixture RemoteDesk",
  sshTarget: "relay.example.invalid",
  autoConnect: false,
  forwards: [],
  browser: { enabled: false, backendPort: 5001, profileId: "profile-1", approvedBrowserGroupId: null },
  remoteDesktop: relay,
});
let channel = new FixtureChannel(host.config.sshTarget, relay);
host.remoteDesktop = channel;
host.runtime.state = "ready";

async function refresh(probeError?: string) {
  channel.probeError = probeError;
  // Make the next scheduled refresh eligible without sleeping.
  host.remoteDesktopChecked = 0;
  await refreshRemoteDesktop(host, () => true, () => {});
  const remote = host.runtime.remoteDesktop;
  ok(remote);
  return remote;
}

async function expectRebuildAfterTimeout() {
  const remote = await refresh(timeout);
  equal(host.runtime.state, "ready");
  equal(remote.error?.code, "REMOTE_DESKTOP_TIMEOUT");
  equal(remote.error.message, "RemoteDesk 连接检查超时");
  equal(remote.address, null);
  equal(host.remoteDesktop, null);
  equal(channel.stops, 1);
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
equal(channel.stops, 0);

// The third timeout closes the verified channel so the owner can rebuild it.
await expectRebuildAfterTimeout();

// A freshly built channel that verifies returns to ready.
channel = new FixtureChannel(host.config.sshTarget, relay);
host.remoteDesktop = channel;
const rebuilt = await refresh();
equal(rebuilt.state, "ready");
equal(rebuilt.error, null);
equal(rebuilt.address, channel.address);

// The relay's SSH process can exit while the TLS probe is waiting for a response.
channel.exitDuringProbe = true;
await expectRebuildAfterTimeout();

// A freshly built channel that never verified still reports genuine timeouts as failed.
channel = new FixtureChannel(host.config.sshTarget, relay);
host.remoteDesktop = channel;
host.runtime.remoteDesktop = { state: "starting", error: null, address: null, checkedAt: null };
const fresh = await refresh(timeout);
equal(fresh.state, "failed");
equal(fresh.error?.code, "REMOTE_DESKTOP_TIMEOUT");
equal(host.remoteDesktop, null);
equal(channel.stops, 1);
ok(host.remoteDesktopChecked > 0);

console.log(`REPRO_PASSED:${issue}`);
