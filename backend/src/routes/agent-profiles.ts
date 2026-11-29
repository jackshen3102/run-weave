import { Router } from "express";
import { ConfigurationError } from "@runweave/config-node";
import type { AgentProfilesService } from "../agent-profiles/service";

export function createAgentProfilesRouter(
  service: AgentProfilesService,
): Router {
  const router = Router();
  router.get("/", async (request, response, next) => {
    try {
      response.setHeader("Cache-Control", "no-store");
      if (request.query.refresh !== undefined && request.query.refresh !== "1") {
        response.status(400).json({ message: "Invalid refresh query" });
        return;
      }
      response.json(
        await service.listProfiles({
          forceProbe: request.query.refresh === "1",
        }),
      );
    } catch (error) {
      if (error instanceof ConfigurationError) {
        response.status(409).json({
          code: error.code,
          message: "Agent 预设配置校验未通过",
        });
        return;
      }
      next(error);
    }
  });
  return router;
}
