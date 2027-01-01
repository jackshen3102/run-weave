import { Router } from "express";
import { isLocalDirectHttpRequest } from "../server/local-request";
import type { LinkSupervisor } from "../link/supervisor";

export function linkRoutes(owner: LinkSupervisor) {
  const router = Router();
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!isLocalDirectHttpRequest(req)) {
      res.sendStatus(403);
      return;
    }
    next();
  });
  router.get("/", (_req, res) => {
    res.json(owner.snapshot());
  });
  router.put("/", async (req, res) => {
    if (typeof req.body?.enabled !== "boolean") {
      res.sendStatus(400);
      return;
    }
    try {
      res.json(await owner.setEnabled(req.body.enabled));
    } catch {
      res.status(409).json({ code: "LINK_PROFILE_UNAVAILABLE" });
    }
  });
  return router;
}
