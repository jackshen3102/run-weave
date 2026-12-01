import { Router } from "express";
import { z } from "zod";
import { type RuntimeStatusTriageService } from "../runtime-status-triage/service";
import { RuntimeStatusTriageError } from "../runtime-status-triage/types";

const revisionBodySchema = z
  .object({
    expectedRevision: z.number().int().positive(),
  })
  .strict();

const snoozeBodySchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    mode: z.enum(["1h", "until-recovered"]),
  })
  .strict();

function handleError(
  error: unknown,
  res: import("express").Response,
  next: import("express").NextFunction,
): void {
  if (error instanceof RuntimeStatusTriageError) {
    res.status(error.statusCode).json({
      code: error.code,
      message: error.message,
    });
    return;
  }
  next(error);
}

export function createRuntimeStatusTriageRouter(
  service: RuntimeStatusTriageService,
): Router {
  const router = Router();

  router.get("/", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(service.getSnapshot());
  });

  router.post("/incidents/:incidentId/snooze", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = snoozeBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: "invalid_input",
        message: "Invalid snooze payload",
      });
      return;
    }
    try {
      const snapshot = await service.snoozeIncident(
        req.params.incidentId,
        parsed.data.mode,
        parsed.data.expectedRevision,
      );
      res.json(snapshot);
    } catch (error) {
      handleError(error, res, next);
    }
  });

  router.post("/incidents/:incidentId/unsnooze", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = revisionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: "invalid_input",
        message: "Invalid unsnooze payload",
      });
      return;
    }
    try {
      const snapshot = await service.unsnoozeIncident(
        req.params.incidentId,
        parsed.data.expectedRevision,
      );
      res.json(snapshot);
    } catch (error) {
      handleError(error, res, next);
    }
  });

  router.post("/incidents/:incidentId/trigger", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const idempotencyKey = req.header("Idempotency-Key")?.trim();
    if (!idempotencyKey || idempotencyKey.length > 128) {
      res.status(400).json({
        code: "idempotency_key_required",
        message: "Idempotency-Key header is required",
      });
      return;
    }
    const parsed = revisionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: "invalid_input",
        message: "Invalid trigger payload",
      });
      return;
    }
    try {
      const snapshot = await service.triggerIncident(
        req.params.incidentId,
        parsed.data.expectedRevision,
        idempotencyKey,
      );
      res.json(snapshot);
    } catch (error) {
      handleError(error, res, next);
    }
  });

  router.post("/incidents/:incidentId/dismiss", async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = revisionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: "invalid_input",
        message: "Invalid dismiss payload",
      });
      return;
    }
    try {
      const snapshot = await service.dismissIncident(
        req.params.incidentId,
        parsed.data.expectedRevision,
      );
      res.json(snapshot);
    } catch (error) {
      handleError(error, res, next);
    }
  });

  return router;
}
