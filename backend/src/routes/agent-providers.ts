import { Router } from "express";
import type { AgentCapabilitiesService } from "../agent-capabilities/service";
import type { AgentModelCatalogService } from "../agent-model-catalog/service";
import type { AgentProviderRegistry } from "../agent-providers";

/** Read-only provider manifest, availability, capabilities and catalog summary endpoint. */
export function createAgentProvidersRouter(dependencies: {
  registry: AgentProviderRegistry;
  capabilitiesService: AgentCapabilitiesService;
  modelCatalogService: AgentModelCatalogService;
}): Router {
  const router = Router();
  router.get("/", async (request, response, next) => {
    try {
      if (
        request.query.refresh !== undefined &&
        request.query.refresh !== "1"
      ) {
        response.status(400).json({ message: "Invalid refresh query" });
        return;
      }
      const forceProbe = request.query.refresh === "1";
      const [capabilities, catalogs] = await Promise.all([
        dependencies.capabilitiesService.getCapabilities({ forceProbe }),
        dependencies.modelCatalogService.getCatalogs({ forceProbe }),
      ]);
      response.setHeader("Cache-Control", "no-store");
      response.json(
        await dependencies.registry.buildSnapshotResponse({
          capabilities,
          catalogs,
          forceProbe: false,
        }),
      );
    } catch (error) {
      next(error);
    }
  });
  return router;
}
