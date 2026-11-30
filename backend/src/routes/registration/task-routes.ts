import type { Express, RequestHandler } from "express";
import type { RuntimeServices } from "../../bootstrap/runtime-services-contract";
import { registerTaskSupervisionRoutes } from "../task-supervision";
export function registerTerminalTaskRoutes(app: Express, services: Pick<RuntimeServices, "taskSupervisionService">, requireAuth: RequestHandler, requireTunnelAuth: RequestHandler) {
  registerTaskSupervisionRoutes(app, services.taskSupervisionService, requireAuth, requireTunnelAuth);
}
