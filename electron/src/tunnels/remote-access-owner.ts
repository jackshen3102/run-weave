import type {
  TunnelHostConfig,
  TunnelHostRuntime,
  TunnelState,
} from "@runweave/shared/tunnels";
import { desktopRuntime } from "../desktop/runtime-state.js";
import {
  RemoteAccessChannel,
  RemoteAccessVerificationError,
} from "./remote-access.js";
import { logDesktopIncident } from "../desktop/diagnostics.js";
import { isSshAuthErrorCode } from "./ssh-process.js";
export interface RemoteAccessOwner {
  config: TunnelHostConfig;
  runtime: TunnelHostRuntime;
  remote: RemoteAccessChannel | null;
  remoteBusy: boolean;
  remoteEpoch: number;
  remoteChecked: number;
  remoteTimeouts: number;
}
const state = (
  state: TunnelState["state"],
  error: TunnelState["error"] = null,
): TunnelState => ({ state, error });
function failure(error: unknown): NonNullable<TunnelState["error"]> {
  const message = error instanceof Error ? error.message : "远程访问不可用";
  const [code, ...rest] = message.split(": ");
  return {
    code: code ?? "REMOTE_ACCESS_FAILED",
    message: rest.join(": ") || message,
  };
}
export async function stopRemoteAccess(h: RemoteAccessOwner) {
  ++h.remoteEpoch;
  const channel = h.remote;
  h.remote = null;
  h.remoteChecked = 0;
  h.remoteTimeouts = 0;
  h.runtime.remoteAccess = {
    ...state(h.config.remoteAccess?.enabled ? "waiting" : "disabled"),
    address: null,
    checkedAt: null,
  };
  await channel?.stop();
}
export async function refreshRemoteAccess(
  h: RemoteAccessOwner,
  current: () => boolean,
  publish: () => void,
) {
  const config = h.config.remoteAccess;
  if (!config?.enabled || h.remoteBusy || Date.now() - h.remoteChecked < 15000)
    return;
  h.remoteBusy = true;
  h.remoteChecked = Date.now();
  const epoch = h.remoteEpoch;
  const generation = h.runtime.generation;
  const active = () =>
    current() && h.runtime.generation === generation && h.remoteEpoch === epoch;
  let channel = h.remote;
  const started = Date.now();
  try {
    const base = desktopRuntime.packagedBackendState.backendUrl;
    if (!base)
      throw new Error(
        "LOCAL_BACKEND_UNAVAILABLE: 本机服务尚未就绪，请检查运行状态",
      );
    if (channel && channel.backendUrl !== base) {
      await channel.stop();
      h.remote = null;
      channel = null;
      h.remoteTimeouts = 0;
    }
    if (!active()) return;
    if (!channel) {
      const previous = h.runtime.remoteAccess;
      if (previous?.error?.code === "REMOTE_ACCESS_PROBE_TIMEOUT")
        h.runtime.remoteAccess = {
          ...previous,
          state: "reconnecting",
          address: null,
        };
      else if (!previous?.error)
        h.runtime.remoteAccess = {
          ...state("starting"),
          address: null,
          checkedAt: null,
        };
      channel = new RemoteAccessChannel(h.config.sshTarget, config, base);
      h.remote = channel;
      await channel.start();
    }
    if (!active()) {
      await channel.stop();
      return;
    }
    const identity = await channel.verify();
    if (active()) {
      if (h.remoteTimeouts || h.runtime.remoteAccess?.state !== "ready")
        logDesktopIncident({
          event: "remote-access.ready",
          details: {
            hostId: h.config.id,
            channelId: channel.channelId,
            ...identity,
            durationMs: Date.now() - started,
          },
        });
      h.remoteTimeouts = 0;
      h.runtime.remoteAccess = {
        ...state("ready"),
        address: channel.address,
        checkedAt: Date.now(),
      };
    }
  } catch (error) {
    const detail = failure(error);
    const verifiedTimeout =
      error instanceof RemoteAccessVerificationError &&
      error.transient &&
      channel !== null &&
      h.runtime.remoteAccess?.address === channel.address;
    const retainTimeout = verifiedTimeout && !!channel?.alive;
    if (active()) {
      h.remoteTimeouts = retainTimeout ? h.remoteTimeouts + 1 : 0;
      const retained = retainTimeout && h.remoteTimeouts < 3;
      logDesktopIncident({
        event: "remote-access.verify.failed",
        level: "warn",
        details: {
          hostId: h.config.id,
          channelId: channel?.channelId,
          code: detail.code,
          phase:
            error instanceof RemoteAccessVerificationError
              ? error.phase
              : "channel",
          consecutiveTimeouts: h.remoteTimeouts,
          retained,
          durationMs: Date.now() - started,
        },
      });
      if (retained) {
        h.runtime.remoteAccess = {
          ...state("reconnecting", detail),
          address: channel!.address,
          checkedAt: Date.now(),
        };
        return;
      }
    }
    await channel?.stop();
    if (active()) {
      h.remote = null;
      // Rebuild on the next tick when a verified channel's SSH exited mid-probe
      // or it exhausted its timeout budget; only fresh channel failures report failed.
      if (verifiedTimeout) h.remoteTimeouts = 0;
      h.runtime.remoteAccess = {
        ...state(
          verifiedTimeout
            ? "reconnecting"
            : isSshAuthErrorCode(detail.code)
              ? "needs_auth"
              : "failed",
          detail,
        ),
        address: null,
        checkedAt: Date.now(),
      };
      h.remoteChecked = verifiedTimeout ? 0 : Date.now();
    }
  } finally {
    h.remoteBusy = false;
    publish();
  }
}
