import { Router } from "express";
import { z } from "zod";
import {
  formatTrajectoryDigestMarkdown,
  type TrajectoryService,
} from "../trajectory";

const idParamSchema = z.string().trim().min(1).max(256);

const treeQuerySchema = z
  .object({
    maxSpans: z.coerce.number().int().min(1).max(1000).optional(),
    since: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

const digestQuerySchema = z
  .object({
    maxBytes: z.coerce.number().int().min(256).max(16_384).optional(),
    maxSpans: z.coerce.number().int().min(1).max(1000).optional(),
    since: z.string().datetime({ offset: true }).optional(),
    format: z.enum(["json", "markdown"]).default("json"),
  })
  .strict();

const exportQuerySchema = z
  .object({
    format: z.enum(["atif"]).default("atif"),
    maxSpans: z.coerce.number().int().min(1).max(1000).optional(),
    since: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

export function createTrajectoryRouter(service: TrajectoryService): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  router.get("/by-terminal/:terminalSessionId", async (req, res, next) => {
    try {
      const terminalSessionId = idParamSchema.parse(req.params.terminalSessionId);
      const query = treeQuerySchema.parse(req.query);
      const tree = await service.getTreeByTerminal(terminalSessionId, {
        maxSpans: query.maxSpans,
        since: query.since,
      });
      if (!tree) {
        res.status(404).json({ error: "trajectory_not_found" });
        return;
      }
      res.json(tree);
    } catch (error) {
      next(error);
    }
  });

  router.get("/by-terminal/:terminalSessionId/digest", async (req, res, next) => {
    try {
      const terminalSessionId = idParamSchema.parse(req.params.terminalSessionId);
      const query = digestQuerySchema.parse(req.query);
      const digest = await service.getDigestByTerminal(terminalSessionId, {
        maxBytes: query.maxBytes,
        maxSpans: query.maxSpans,
        since: query.since,
      });
      if (!digest) {
        res.status(404).json({ error: "trajectory_not_found" });
        return;
      }
      if (query.format === "markdown") {
        res
          .type("text/markdown; charset=utf-8")
          .send(formatTrajectoryDigestMarkdown(digest, { maxBytes: query.maxBytes }));
        return;
      }
      res.json(digest);
    } catch (error) {
      next(error);
    }
  });

  router.get("/by-terminal/:terminalSessionId/export", async (req, res, next) => {
    try {
      const terminalSessionId = idParamSchema.parse(req.params.terminalSessionId);
      const query = exportQuerySchema.parse(req.query);
      const exported = await service.exportAtifByTerminal(terminalSessionId, {
        maxSpans: query.maxSpans,
        since: query.since,
      });
      if (!exported) {
        res.status(404).json({ error: "trajectory_not_found" });
        return;
      }
      res.json(exported);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:trajectoryId", async (req, res, next) => {
    try {
      const trajectoryId = idParamSchema.parse(req.params.trajectoryId);
      const query = treeQuerySchema.parse(req.query);
      const tree = await service.getTreeById(trajectoryId, {
        maxSpans: query.maxSpans,
        since: query.since,
      });
      if (!tree) {
        res.status(404).json({ error: "trajectory_not_found" });
        return;
      }
      res.json(tree);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:trajectoryId/digest", async (req, res, next) => {
    try {
      const trajectoryId = idParamSchema.parse(req.params.trajectoryId);
      const query = digestQuerySchema.parse(req.query);
      const digest = await service.getDigestById(trajectoryId, {
        maxBytes: query.maxBytes,
        maxSpans: query.maxSpans,
        since: query.since,
      });
      if (!digest) {
        res.status(404).json({ error: "trajectory_not_found" });
        return;
      }
      if (query.format === "markdown") {
        res
          .type("text/markdown; charset=utf-8")
          .send(formatTrajectoryDigestMarkdown(digest, { maxBytes: query.maxBytes }));
        return;
      }
      res.json(digest);
    } catch (error) {
      next(error);
    }
  });

  router.get("/:trajectoryId/export", async (req, res, next) => {
    try {
      const trajectoryId = idParamSchema.parse(req.params.trajectoryId);
      const query = exportQuerySchema.parse(req.query);
      const exported = await service.exportAtifById(trajectoryId, {
        maxSpans: query.maxSpans,
        since: query.since,
      });
      if (!exported) {
        res.status(404).json({ error: "trajectory_not_found" });
        return;
      }
      res.json(exported);
    } catch (error) {
      next(error);
    }
  });

  router.use(((error, _req, res, _next) => {
    void _next;
    if (error instanceof z.ZodError) {
      res.status(400).json({
        error: "invalid_trajectory_request",
        details: error.flatten(),
      });
      return;
    }
    res.status(500).json({ error: "trajectory_request_failed" });
  }) as import("express").ErrorRequestHandler);

  return router;
}
