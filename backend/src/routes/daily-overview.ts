import { Router } from "express";
import { z } from "zod";
import {
  DAILY_OVERVIEW_WINDOWS,
  type DailyOverviewWindowHours,
} from "@runweave/shared/daily-overview";
import type { DailyOverviewService } from "../daily-overview/service";

const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;

const triggerAnalyzeSchema = z
  .object({
    windowHours: z.union([z.literal(24), z.literal(168)]).optional(),
    suijiDailyDigest: z
      .object({
        workDays: z
          .array(
            z
              .object({
                date: z.string().regex(isoDateRegex),
                count: z.number().int().min(0).max(10_000),
                coverage: z.enum(["complete", "partial", "unknown"]),
              })
              .strict(),
          )
          .max(14),
        browseDayCounts: z
          .array(
            z
              .object({
                provider: z.string().trim().min(1).max(32),
                todayCount: z.number().int().min(0).max(10_000),
                avg7dCount: z.number().min(0).max(10_000),
                errorCount: z.number().int().min(0).max(1_000),
              })
              .strict(),
          )
          .max(16)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

function parseWindowHours(raw: unknown): DailyOverviewWindowHours | null {
  if (raw === undefined) return 24;
  if (typeof raw !== "string") return null;
  const parsed = Number(raw);
  return (DAILY_OVERVIEW_WINDOWS as readonly number[]).includes(parsed)
    ? (parsed as DailyOverviewWindowHours)
    : null;
}

export function createDailyOverviewRouter(
  service: DailyOverviewService,
): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/", async (req, res) => {
    const windowHours = parseWindowHours(req.query.windowHours);
    if (!windowHours) {
      res.status(400).json({
        code: "INVALID_WINDOW_HOURS",
        message: "windowHours must be 24 or 168",
      });
      return;
    }
    try {
      res.json(await service.overview(windowHours));
    } catch {
      res.status(503).json({
        code: "DAILY_OVERVIEW_UNAVAILABLE",
        message: "Daily overview is temporarily unavailable",
      });
    }
  });

  router.post("/analyze", async (req, res) => {
    const parsed = triggerAnalyzeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        code: "INVALID_ANALYZE_REQUEST",
        message: "Invalid daily overview analyze payload",
      });
      return;
    }
    try {
      const result = await service.triggerAnalysis(parsed.data);
      res.status(result.started ? 202 : 200).json(result.snapshot);
    } catch {
      res.status(503).json({
        code: "DAILY_OVERVIEW_ANALYZE_UNAVAILABLE",
        message: "Daily AI analysis is temporarily unavailable",
      });
    }
  });

  return router;
}
