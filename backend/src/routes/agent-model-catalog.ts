import { Router } from "express";
import type { AgentModelCatalogService } from "../agent-model-catalog/service";

export function createAgentModelCatalogRouter(
  service: AgentModelCatalogService,
): Router {
  const router = Router();
  router.get("/", async (request, response, next) => {
    try {
      if (request.query.refresh !== undefined && request.query.refresh !== "1") {
        response.status(400).json({ message: "Invalid refresh query" });
        return;
      }
      response.json(
        await service.getCatalogs({
          forceProbe: request.query.refresh === "1",
        }),
      );
    } catch (error) {
      next(error);
    }
  });
  router.get("/cli-health", async (request, response, next) => {
    try {
      if (request.query.refresh !== undefined && request.query.refresh !== "1") {
        response.status(400).json({ message: "Invalid refresh query" });
        return;
      }
      response.json(
        await service.getCliHealth({
          forceRefresh: request.query.refresh === "1",
        }),
      );
    } catch (error) {
      next(error);
    }
  });
  return router;
}
