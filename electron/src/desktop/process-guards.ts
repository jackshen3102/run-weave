import net from "node:net";
import type { DesktopIncidentLogger } from "./incident-logger.js";

type SocketWithTos = net.Socket & {
  setTypeOfService?: (tos: number) => net.Socket;
};

const BEST_EFFORT_TOS_ERROR_CODES = new Set([
  "EINVAL",
  "EBADF",
  "ENOTCONN",
  "ENOPROTOOPT",
  "EOPNOTSUPP",
  "ECONNRESET",
]);

const RECOVERABLE_IO_ERROR_CODES = new Set([
  "EPIPE",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
]);

let socketTosGuardInstalled = false;
let exceptionHandlersRegistered = false;

function readErrnoException(error: unknown): NodeJS.ErrnoException | null {
  return error instanceof Error ? (error as NodeJS.ErrnoException) : null;
}

export function isBestEffortTosError(error: unknown): boolean {
  const err = readErrnoException(error);
  return Boolean(
    err &&
      err.syscall === "setTypeOfService" &&
      typeof err.code === "string" &&
      BEST_EFFORT_TOS_ERROR_CODES.has(err.code),
  );
}

export function isRecoverableProcessSocketError(error: unknown): boolean {
  if (isBestEffortTosError(error)) {
    return true;
  }
  const err = readErrnoException(error);
  return Boolean(
    err &&
      typeof err.code === "string" &&
      RECOVERABLE_IO_ERROR_CODES.has(err.code),
  );
}

/**
 * Node 24's bundled undici calls socket.setTypeOfService(0) unconditionally in
 * writeH1 without a try/catch (nodejs/undici#5544). On macOS, sockets tearing
 * down during SSH tunnel drops can synchronously throw EINVAL/EBADF and escape
 * fetch() as a process-level uncaughtException. Treat IP_TOS as best-effort
 * here, matching Node's own Windows behavior.
 */
export function installSocketTypeOfServiceGuard(): void {
  if (socketTosGuardInstalled) {
    return;
  }
  const proto = net.Socket.prototype as SocketWithTos;
  const original = proto.setTypeOfService;
  if (typeof original !== "function") {
    return;
  }
  socketTosGuardInstalled = true;
  proto.setTypeOfService = function guardedSetTypeOfService(
    this: net.Socket,
    tos: number,
  ): net.Socket {
    try {
      return original.call(this, tos);
    } catch (error) {
      if (isBestEffortTosError(error)) {
        return this;
      }
      throw error;
    }
  };
}

/**
 * Register a real `uncaughtException` listener (not just `uncaughtExceptionMonitor`)
 * so Electron's default handler does not open a blocking synchronous NSAlert
 * (`dialog.showErrorBox`), which freezes the main event loop and stops remote
 * access tunnels from recovering when the Mac is unattended.
 */
export function registerDesktopProcessExceptionHandlers(
  getIncidentLogger: () => DesktopIncidentLogger | null,
): void {
  if (exceptionHandlersRegistered) {
    return;
  }
  exceptionHandlersRegistered = true;

  process.on("uncaughtException", (error, origin) => {
    const recoverable = isRecoverableProcessSocketError(error);
    try {
      getIncidentLogger()?.error("desktop.process.uncaughtException", {
        error,
        origin,
        recoverable,
      });
    } catch {
      // Never let incident logging re-throw inside an uncaughtException handler.
    }
    try {
      console.error("[electron] uncaught exception", {
        origin,
        recoverable,
        error,
      });
    } catch {
      // Stderr pipe may already be closed (EPIPE) when launched headless.
    }
  });

  process.on("unhandledRejection", (reason) => {
    try {
      getIncidentLogger()?.error("desktop.process.unhandledRejection", {
        reason:
          reason instanceof Error
            ? { name: reason.name, message: reason.message, stack: reason.stack }
            : String(reason),
      });
    } catch {
      // Keep unhandledRejection logging best-effort.
    }
    try {
      console.error("[electron] unhandled rejection", reason);
    } catch {
      // Stderr pipe may already be closed.
    }
  });
}
