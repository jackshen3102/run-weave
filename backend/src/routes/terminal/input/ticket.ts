import type { Response, Router } from "express";
import { performance } from "node:perf_hooks";
import type { CreateTerminalEventsWsTicketResponse, CreateTerminalWsTicketResponse } from "@runweave/shared/terminal/session";
import type { AuthService } from "../../../auth/service";
import { readBearerToken } from "../../../auth/middleware";
import { logger } from "../../../logging/index";
import type { TerminalSessionManager } from "../../../terminal/manager/manager";
import type { TerminalEventService } from "../../../terminal/state/terminal-event-service";

const SLOW_WS_TICKET_THRESHOLD_MS = 50;
const ticketLogger = logger.child({ component: "terminal-ws-ticket" });

function sendTicketResponse(
  res: Response,
  route: string,
  startedAt: number,
  status: number,
  payload: unknown,
  terminalSessionId?: string,
): void {
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  res.setHeader("Server-Timing", `ws-ticket;dur=${durationMs}`);
  if (durationMs >= SLOW_WS_TICKET_THRESHOLD_MS) {
    ticketLogger.warn("terminal.ws_ticket.slow", {
      route,
      status,
      durationMs,
      ...(terminalSessionId ? { terminalSessionId } : {}),
    });
  }
  res.status(status).json(payload);
}

type TerminalTicketRouteOptions = {
  authService?: AuthService;
  terminalEventService?: TerminalEventService;
};

function resolveAuthenticatedSessionId(
  authService: AuthService | undefined,
  authorizationHeader: string | undefined,
): string | null {
  if (!authService) {
    return null;
  }
  const token = readBearerToken({
    headers: { authorization: authorizationHeader },
  } as never);
  if (!token) {
    return null;
  }
  return authService.verifyAccessToken(token)?.sessionId ?? null;
}

export function registerTerminalTicketRoutes(
  router: Router,
  terminalSessionManager: TerminalSessionManager,
  options?: TerminalTicketRouteOptions,
): void {
  const handleTerminalEventsWsTicket = (authorizationHeader?: string) => {
    if (!options?.authService || !options.terminalEventService) {
      return {
        status: 503,
        payload: { message: "Terminal ticket service unavailable" },
      };
    }
    const authSessionId = resolveAuthenticatedSessionId(
      options.authService,
      authorizationHeader,
    );
    if (!authSessionId) {
      return { status: 401, payload: { message: "Unauthorized" } };
    }

    const issued = options.authService.issueTemporaryToken({
      sessionId: authSessionId,
      tokenType: "terminal-events-ws",
      resource: {},
      ttlMs: 60_000,
    });
    const payload: CreateTerminalEventsWsTicketResponse = {
      ticket: issued.token,
      expiresIn: issued.expiresIn,
      baselineEventId: options.terminalEventService.getLatestId(),
      streamId: options.terminalEventService.getStreamId(),
    };
    return { status: 200, payload };
  };

  router.post("/events/ws-ticket", (req, res) => {
    const startedAt = performance.now();
    const result = handleTerminalEventsWsTicket(req.headers.authorization);
    sendTicketResponse(res, "/events/ws-ticket", startedAt, result.status, result.payload);
  });
  router.post("/completion-events/ws-ticket", (req, res) => {
    const startedAt = performance.now();
    const result = handleTerminalEventsWsTicket(req.headers.authorization);
    sendTicketResponse(res, "/completion-events/ws-ticket", startedAt, result.status, result.payload);
  });

  router.post("/session/:id/ws-ticket", (req, res) => {
    const startedAt = performance.now();
    const session = terminalSessionManager.getSession(req.params.id);
    if (!session) {
      sendTicketResponse(res, "/session/:id/ws-ticket", startedAt, 404, { message: "Terminal session not found" }, req.params.id);
      return;
    }
    if (!options?.authService) {
      sendTicketResponse(res, "/session/:id/ws-ticket", startedAt, 503, { message: "Terminal ticket service unavailable" }, session.id);
      return;
    }
    const authSessionId = resolveAuthenticatedSessionId(
      options.authService,
      req.headers.authorization,
    );
    if (!authSessionId) {
      sendTicketResponse(res, "/session/:id/ws-ticket", startedAt, 401, { message: "Unauthorized" }, session.id);
      return;
    }

    const issued = options.authService.issueTemporaryToken({
      sessionId: authSessionId,
      tokenType: "terminal-ws",
      resource: { terminalSessionId: session.id },
      ttlMs: 60_000,
    });
    const payload: CreateTerminalWsTicketResponse = {
      ticket: issued.token,
      expiresIn: issued.expiresIn,
    };
    sendTicketResponse(res, "/session/:id/ws-ticket", startedAt, 200, payload, session.id);
  });
}
