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

  const channel = new FixtureChannel(host.config.sshTarget, relay, backendUrl);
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

  equal((await refresh()).state, "ready");
  const firstTimeout = await refresh(timeout);
  equal(firstTimeout.error?.code, timeout.code);
  equal(firstTimeout.address, channel.address);
  equal(host.remote, channel);
  equal(channel.stops, 0);

  // The Electron reporter projects a failed relay on a ready host as unhealthy.
  if (firstTimeout.state === "failed") {
    console.log("REPRO_FAILED:" + issue + ":unhealthy");
    process.exitCode = 42;
  } else {
    equal(firstTimeout.state, "reconnecting");
    const recovered = await refresh();
    equal(recovered.state, "ready");
    equal(recovered.error, null);

    equal((await refresh(timeout)).state, "reconnecting");
    equal((await refresh(timeout)).state, "reconnecting");
    equal(channel.stops, 0);
    const exhausted = await refresh(timeout);
    equal(exhausted.state, "failed");
    equal(exhausted.error?.code, timeout.code);
    equal(exhausted.address, null);
    equal(host.remote, null);
    equal(channel.stops, 1);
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
