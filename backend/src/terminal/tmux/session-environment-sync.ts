import { configuration } from "@runweave/config-node";
import type { TerminalSessionSource } from "@runweave/shared/terminal/session";
import type { TerminalSessionManager } from "../manager/manager";
import { buildTmuxSessionRuntimeEnvironment } from "../runtime/environment";
import {
  isTmuxBackedSession,
  resolveTmuxTarget,
} from "../runtime/launcher";
import { isProcessExitCode } from "./internals";
import type { TmuxService, TmuxTarget } from "./service";
import { refreshSshAuthSockBridge } from "./ssh-auth-sock";

const TMUX_ENVIRONMENT_SYNC_SOCKET_CONCURRENCY = 2;

export async function syncExistingTmuxSessionEnvironments(
  terminalSessionManager: TerminalSessionManager,
  tmuxService: TmuxService,
  env: NodeJS.ProcessEnv = process.env,
): Promise<
  Array<{ terminalSessionId: string; socketPath: string; error: unknown }>
> {
  await refreshSshAuthSockBridge(
    configuration().context.configRoot,
    env,
  ).catch(() => undefined);
  const sessionsBySocket = new Map<
    string,
    Array<{
      terminalSessionId: string;
      projectId: string;
      trajectoryId?: string;
      parentTrajectorySpanId?: string;
      source?: TerminalSessionSource;
      target: TmuxTarget;
    }>
  >();
  const sessions = terminalSessionManager
    .listSessions()
    .filter(
      (session) => session.status === "running" && isTmuxBackedSession(session),
    )
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
  for (const session of sessions) {
    const trajectoryId =
      session.trajectoryId ??
      (await terminalSessionManager.ensureSessionTrajectoryId(session.id));
    const target = resolveTmuxTarget(session, tmuxService);
    const socketSessions = sessionsBySocket.get(target.socketPath) ?? [];
    socketSessions.push({
      terminalSessionId: session.id,
      projectId: session.projectId,
      trajectoryId,
      parentTrajectorySpanId: session.parentTrajectorySpanId,
      source: session.source,
      target,
    });
    sessionsBySocket.set(target.socketPath, socketSessions);
  }

  const socketEntries = Array.from(sessionsBySocket.entries());
  const failures: Array<{
    terminalSessionId: string;
    socketPath: string;
    error: unknown;
  }> = [];
  for (
    let index = 0;
    index < socketEntries.length;
    index += TMUX_ENVIRONMENT_SYNC_SOCKET_CONCURRENCY
  ) {
    const batchFailures = await Promise.all(
      socketEntries
        .slice(index, index + TMUX_ENVIRONMENT_SYNC_SOCKET_CONCURRENCY)
        .map(async ([socketPath, socketSessions]) => {
          const firstSession = socketSessions[0];
          if (!firstSession) {
            return null;
          }
          try {
            await tmuxService.sanitizeGlobalEnvironment(firstSession.target);
            const liveSessionNames = new Set(
              (await tmuxService.listSessions(socketPath)).map(
                (session) => session.sessionName,
              ),
            );
            for (const session of socketSessions) {
              if (!liveSessionNames.has(session.target.sessionName)) {
                continue;
              }
              try {
                await tmuxService.syncSessionEnvironment(
                  session.target,
                  buildTmuxSessionRuntimeEnvironment(
                    {
                      terminalSessionId: session.terminalSessionId,
                      projectId: session.projectId,
                      trajectoryId: session.trajectoryId,
                      parentTrajectorySpanId: session.parentTrajectorySpanId,
                      source: session.source,
                      tmuxSessionName: session.target.sessionName,
                      tmuxSocketPath: session.target.socketPath,
                    },
                    env,
                  ),
                );
              } catch (error) {
                if (isProcessExitCode(error, 1)) {
                  continue;
                }
                return {
                  terminalSessionId: session.terminalSessionId,
                  socketPath,
                  error,
                };
              }
            }
            return null;
          } catch (error) {
            return {
              terminalSessionId: firstSession.terminalSessionId,
              socketPath,
              error,
            };
          }
        }),
    );
    failures.push(
      ...batchFailures.filter((failure) => failure !== null),
    );
  }
  return failures;
}
