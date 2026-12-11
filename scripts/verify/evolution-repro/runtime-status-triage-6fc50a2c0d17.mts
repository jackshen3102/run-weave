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
  stops = 0;

  override get alive() {
    return this.stops === 0;
  }

  override async verify() {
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
const channel = new FixtureChannel(host.config.sshTarget, relay);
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

equal((await refresh()).state, "ready");
const firstTimeout = await refresh(timeout);
equal(firstTimeout.error?.code, "REMOTE_DESKTOP_TIMEOUT");
equal(firstTimeout.address, channel.address);
equal(host.remoteDesktop, channel);
equal(channel.stops, 0);
// The Electron reporter maps a failed RemoteDesk child on a ready SSH host to unhealthy.
if (firstTimeout.state === "failed") {
  console.log(`REPRO_FAILED:${issue}:unhealthy`);
  process.exitCode = 42;
} else {
  equal(firstTimeout.state, "reconnecting");
  equal((await refresh(timeout)).state, "reconnecting");
  const recovered = await refresh();
  equal(recovered.state, "ready");
  equal(recovered.error, null);
  equal(channel.stops, 0);

  equal((await refresh(timeout)).state, "reconnecting");
  equal((await refresh(timeout)).state, "reconnecting");
  const exhausted = await refresh(timeout);
  equal(exhausted.state, "failed");
  equal(exhausted.error?.code, "REMOTE_DESKTOP_TIMEOUT");
  equal(exhausted.address, null);
  equal(host.remoteDesktop, null);
  equal(channel.stops, 1);
  console.log(`REPRO_PASSED:${issue}`);
}
