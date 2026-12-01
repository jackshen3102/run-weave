import type { Express, RequestHandler } from "express";
import type { BackendRuntimeStatusService } from "../../runtime-status/service";
import type { RuntimeStatusTriageService } from "../../runtime-status-triage/service";
import { createRuntimeStatusRouter } from "../runtime-status";
import { createRuntimeStatusTriageRouter } from "../runtime-status-triage";

export function registerRuntimeStatusRoutes(
  app: Express,
  requireAuth: RequestHandler,
  status: BackendRuntimeStatusService,
  triage?: RuntimeStatusTriageService | null,
): void {
  if (triage) {
    app.use(
      "/api/runtime-status/triage",
      requireAuth,
      createRuntimeStatusTriageRouter(triage),
    );
  }
  app.use(
    "/api/runtime-status",
    requireAuth,
    createRuntimeStatusRouter(status.registry),
  );
}
