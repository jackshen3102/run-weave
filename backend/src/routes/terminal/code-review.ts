import type { Router, Response } from "express";
import { z } from "zod";
import { PLAN_REVIEW_MAX_FILES } from "@runweave/shared/terminal/code-review";
import { CodeReviewError } from "../../terminal/code-review/store";
import type { CodeReviewService } from "../../terminal/code-review/service";
const createSchema = z.object({
  requestId: z.string().min(1).max(100),
  kind: z.enum(["code", "plan"]).optional(),
  planFilePaths: z.array(z.string().trim().min(1).max(1024)).min(1).max(PLAN_REVIEW_MAX_FILES).optional(),
  panelId: z.string().min(1).nullable().optional(),
  expectedTarget: z.object({ projectId: z.string().min(1), threadId: z.string().min(1).nullable(), provider: z.string().min(1).nullable() }).strict().optional(),
  replyTo: z.object({ panelId: z.string().min(1).max(100).optional(), tmuxPaneId: z.string().regex(/^%\d+$/).max(32).optional() }).strict().optional(),
  profileId: z.string().trim().min(1).max(80).optional(),
  provider: z.enum(["codex", "agy"]).optional(),
  heterogeneous: z.boolean().optional(),
}).strict();
export function registerTerminalCodeReviewRoutes(router: Router, service?: CodeReviewService) {
  const error = (res: Response, caught: unknown) => {
    if (caught instanceof CodeReviewError) res.status(caught.status).json({ code: caught.code, message: caught.message });
    else res.status(503).json({ code: "review_unavailable", message: "代码 Review 暂不可用" });
  };
  const ready = () => { if (!service) throw new CodeReviewError(501, "unsupported", "此电脑尚不支持代码 Review"); return service; };
  router.post("/session/:id/code-reviews", async (req, res) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ code: "invalid_request", message: "Review 请求无效" }); return; }
    if (parsed.data.heterogeneous === true && (parsed.data.profileId || parsed.data.provider)) {
      res.status(400).json({ code: "invalid_request", message: "heterogeneous=true 不能与 profileId 或 provider 同时指定" });
      return;
    }
    const kind = parsed.data.kind ?? "code";
    if (kind === "plan" && !parsed.data.planFilePaths?.length) {
      res.status(400).json({ code: "invalid_plan_files", message: "发起计划 Review 必须至少指定一份 Markdown 文件" });
      return;
    }
    if (kind === "code" && parsed.data.planFilePaths?.length) {
      res.status(400).json({ code: "invalid_request", message: "代码 Review 不支持指定 planFilePaths，请改用计划 Review" });
      return;
    }
    try { res.status(202).json(await ready().create(req.params.id, parsed.data)); } catch (caught) { error(res, caught); }
  });
  router.get("/session/:id/code-reviews/plan-candidates", async (req, res) => {
    try { res.json(await ready().planCandidates(req.params.id)); } catch (caught) { error(res, caught); }
  });
  router.get("/session/:id/code-reviews", async (req, res) => {
    try {
      const before = z.string().uuid().optional().parse(req.query.before);
      const kind = z.enum(["code", "plan"]).optional().parse(req.query.kind);
      const panelId = z.string().min(1).max(100).optional().parse(req.query.panelId);
      res.json(await ready().list(req.params.id, before, kind, panelId));
    } catch (caught) { error(res, caught); }
  });
  router.get("/code-reviews/:reviewId", async (req, res) => {
    try { res.json(await ready().detail(req.params.reviewId)); } catch (caught) { error(res, caught); }
  });
  router.post("/code-reviews/:reviewId/close", async (req, res) => {
    try { res.json(await ready().close(req.params.reviewId)); } catch (caught) { error(res, caught); }
  });
  router.get("/code-reviews/:reviewId/artifacts/:artifactId", async (req, res) => {
    try {
      const artifact = await ready().artifact(req.params.reviewId, req.params.artifactId);
      res.set("Cache-Control", "no-store").set("X-Content-Type-Options", "nosniff").type(artifact.mimeType).send(artifact.bytes);
    } catch (caught) { error(res, caught); }
  });
}
