import { pipeline } from "node:stream/promises";
import type { Request, Response, Router } from "express";
import { z } from "zod";
import type { TerminalSessionManager } from "../../../terminal/manager/manager";
import { openPreviewChangePdf } from "../../../terminal/preview/git";
import { openPreviewPdf } from "../../../terminal/preview/pdf";

const previewPdfFileSchema = z.object({
  path: z.string().min(1),
});

export interface PreviewChangeStreamQuery {
  path: string;
  kind: "staged" | "working" | "branch" | "commit";
  baseOid?: string;
  commitOid?: string;
  side: "old" | "new";
  version: string;
}

interface PdfPreviewRouteHelpers {
  changeQuerySchema: z.ZodType<PreviewChangeStreamQuery>;
  createRequestAbortScope: (
    req: Request,
    res: Response,
  ) => { signal: AbortSignal; dispose: () => void };
  handlePreviewError: (req: Request, res: Response, error: unknown) => void;
  resolveProjectMainBranch: (
    terminalSessionManager: TerminalSessionManager,
    projectId: string,
  ) => string | null;
  resolveProjectPreviewContext: (
    terminalSessionManager: TerminalSessionManager,
    projectId: string,
  ) => { project: { id: string; path: string | null } };
}

function sendPdfHeaders(res: Response, mimeType: string, size: number): void {
  res.status(200).set({
    "Content-Type": mimeType,
    "Content-Length": String(size),
    "Content-Disposition": "inline",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
}

export function registerTerminalPdfPreviewRoutes(
  router: Router,
  terminalSessionManager: TerminalSessionManager,
  helpers: PdfPreviewRouteHelpers,
): void {
  router.all("/project/:id/preview/pdf", async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res
        .status(405)
        .set("Allow", "GET, HEAD")
        .json({ message: "Method not allowed" });
      return;
    }
    const parsed = previewPdfFileSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({
        message: "Invalid request query",
        errors: parsed.error.flatten(),
      });
      return;
    }
    let pdf: Awaited<ReturnType<typeof openPreviewPdf>> | undefined;
    try {
      const { project } = helpers.resolveProjectPreviewContext(
        terminalSessionManager,
        req.params.id,
      );
      pdf = await openPreviewPdf(project.path, parsed.data.path);
      sendPdfHeaders(res, pdf.mimeType, pdf.size);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      await pipeline(
        pdf.handle.createReadStream({
          start: 0,
          end: pdf.size - 1,
          autoClose: false,
        }),
        res,
      );
    } catch (error) {
      if (res.headersSent || res.destroyed || req.aborted) {
        if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }
      helpers.handlePreviewError(req, res, error);
    } finally {
      await pdf?.handle.close().catch(() => undefined);
    }
  });

  router.all("/project/:id/preview/change-pdf", async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res
        .status(405)
        .set("Allow", "GET, HEAD")
        .json({ message: "Method not allowed" });
      return;
    }
    const parsed = helpers.changeQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid change PDF query" });
      return;
    }
    const abortScope = helpers.createRequestAbortScope(req, res);
    let pdf: Awaited<ReturnType<typeof openPreviewChangePdf>> | undefined;
    try {
      const { project } = helpers.resolveProjectPreviewContext(
        terminalSessionManager,
        req.params.id,
      );
      const mainBranch = helpers.resolveProjectMainBranch(
        terminalSessionManager,
        project.id,
      );
      pdf = await openPreviewChangePdf({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
        changeKind: parsed.data.kind,
        mainBranch,
        baseOid: parsed.data.baseOid,
        commitOid: parsed.data.commitOid,
        side: parsed.data.side,
        version: parsed.data.version,
      });
      sendPdfHeaders(res, pdf.mimeType, pdf.size);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      await pdf.streamTo(res, abortScope.signal);
    } catch (error) {
      if (res.headersSent || res.destroyed || req.aborted) {
        if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }
      helpers.handlePreviewError(req, res, error);
    } finally {
      abortScope.dispose();
      await pdf?.close().catch(() => undefined);
    }
  });
}
