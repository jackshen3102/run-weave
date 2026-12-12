import { spawnSync } from "node:child_process";

// Supply the Electron-only dependencies before loading the tunnel code in Node.
const preload = `
  import { registerHooks } from "node:module";
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes("/electron/src/tunnels/")) {
        if (specifier === "../desktop/config.js") {
          return { shortCircuit: true, url: "data:text/javascript,export const isBetaChannel = false;" };
        }
        if (specifier === "../desktop/diagnostics.js") {
          return { shortCircuit: true, url: "data:text/javascript,export function logDesktopIncident() {}" };
        }
      }
      return nextResolve(specifier, context);
    },
  });
`;

const electronSource = new URL("../../../electron/src/", import.meta.url);
const fixture = `
  import { equal, ok } from "node:assert/strict";
  import { desktopRuntime } from "${electronSource}desktop/runtime-state.ts";
  import { createTunnelHost } from "${electronSource}tunnels/host-state.ts";
  import { RemoteAccessChannel, RemoteAccessVerificationError } from "${electronSource}tunnels/remote-access.ts";
  import { refreshRemoteAccess } from "${electronSource}tunnels/remote-access-owner.ts";

  const issue = "rt-status:d1631acfecde4034";
  const timeout = new RemoteAccessVerificationError(
    "REMOTE_ACCESS_PROBE_TIMEOUT", "relay-health", true, "健康探测超时，正在重新检查",
  );
  const backendUrl = "http://127.0.0.1:5001";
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

  class FixtureChannel extends RemoteAccessChannel {
    probeError;
    stops = 0;

    get alive() {
      return this.stops === 0;
    }

    async verify() {
      if (this.probeError) throw this.probeError;
      return { serviceInstanceId: "fixture-backend" };
    }

    async stop() {
      this.stops += 1;
    }
  }

  let channel = new FixtureChannel(host.config.sshTarget, relay, backendUrl);
  desktopRuntime.packagedBackendState.backendUrl = backendUrl;
  host.remote = channel;
  host.runtime.state = "ready";

  async function refresh(probeError) {
    channel.probeError = probeError;
    host.remoteChecked = Number.NEGATIVE_INFINITY;
    await refreshRemoteAccess(host, () => true, () => {});
    ok(host.runtime.remoteAccess);
    return host.runtime.remoteAccess;
  }

  // A verified relay tolerates the first two consecutive probe timeouts.
  equal((await refresh()).state, "ready");
  equal((await refresh(timeout)).state, "reconnecting");
  equal((await refresh(timeout)).state, "reconnecting");
  equal(channel.stops, 0);

  // The third timeout closes the verified relay so the owner can rebuild it.
  const exhausted = await refresh(timeout);
  equal(exhausted.error?.code, timeout.code);
  equal(exhausted.address, null);
  equal(host.remote, null);
  equal(channel.stops, 1);

  // The Electron reporter projects a failed relay on a ready host as unhealthy,
  // although the relay is only being rebuilt ("健康探测超时，正在重新检查").
  if (exhausted.state === "failed") {
    console.log("REPRO_FAILED:" + issue + ":unhealthy");
    process.exitCode = 42;
  } else {
    equal(exhausted.state, "reconnecting");
    // The rebuild is eligible on the next manager tick instead of after a 15 s back-off.
    equal(host.remoteChecked, 0);
    equal(host.remoteTimeouts, 0);

    // A freshly built relay that verifies returns to ready.
    channel = new FixtureChannel(host.config.sshTarget, relay, backendUrl);
    host.remote = channel;
    const rebuilt = await refresh();
    equal(rebuilt.state, "ready");
    equal(rebuilt.error, null);
    equal(rebuilt.address, channel.address);

    // A freshly built relay that never verified still reports timeouts as failed.
    channel = new FixtureChannel(host.config.sshTarget, relay, backendUrl);
    host.remote = channel;
    host.runtime.remoteAccess = { state: "starting", error: null, address: null, checkedAt: null };
    const fresh = await refresh(timeout);
    equal(fresh.state, "failed");
    equal(fresh.error?.code, timeout.code);
    equal(host.remote, null);
    equal(channel.stops, 1);
    ok(host.remoteChecked > 0);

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
