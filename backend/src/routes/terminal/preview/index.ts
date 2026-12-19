import { readPreviewChangeAsset } from "../../../terminal/preview/git";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Request, Response, Router } from "express";
import { z } from "zod";
import { logger } from "../../../logging/index";
import type { TerminalSessionManager } from "../../../terminal/manager/manager";
import { listPreviewDirectory } from "../../../terminal/preview/directory";
import {
  deletePreviewFile,
  clearPreviewFileSearchCache,
  getPreviewFileDiff,
  getPreviewGitBranchChanges,
  getPreviewGitBranchCommits,
  getPreviewGitChanges,
  readPreviewAsset,
  readPreviewFile,
  renamePreviewFile,
  resetPreviewGitChange,
  savePreviewFile,
  searchPreviewContent,
  searchPreviewFiles,
  searchPreviewFolders,
  TerminalPreviewError,
} from "../../../terminal/preview/preview";
import { resolveTerminalFileLink } from "../../../terminal/preview/file-link";
import { openPreviewPdf } from "../../../terminal/preview/pdf";

const terminalPreviewLogger = logger.child({ component: "terminal-preview" });

const previewFileSearchSchema = z.object({
  q: z.string().optional().default(""),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const previewDirectorySchema = z.object({
  path: z.string().optional().default(""),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const previewFileSchema = z.object({
  path: z.string().min(1),
});

const previewFileLinkSchema = z.object({
  path: z.string().max(4096),
  terminalSessionId: z.string().min(1),
  panelId: z.string().min(1).optional(),
  context: z.object({
    linePrefix: z.string().max(4096),
    precedingLines: z.array(z.string().max(4096)).max(8),
  }).optional(),
});

const previewSaveFileSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  expectedMtimeMs: z.number().finite(),
  overwrite: z.boolean().optional(),
});

const previewDeleteFileSchema = z.object({
  path: z.string().min(1),
  expectedMtimeMs: z.number().finite().optional(),
});

const previewRenameFileSchema = z.object({
  path: z.string().min(1),
  nextPath: z.string().min(1),
  expectedMtimeMs: z.number().finite().optional(),
});

const gitOidSchema = z.string().regex(/^[0-9a-f]{40,64}$/);
const previewBranchChangesQuerySchema = z.object({}).strict();
const previewBranchCommitsQuerySchema = z.object({ commitOid: gitOidSchema.optional() }).strict();

function validateDiffTarget(
  value: { kind: "staged" | "working" | "branch" | "commit"; baseOid?: string; commitOid?: string },
  ctx: z.RefinementCtx,
): void {
  const valid =
    value.kind === "branch"
      ? Boolean(value.baseOid) && value.commitOid === undefined
      : value.kind === "commit"
        ? Boolean(value.commitOid) && value.baseOid === undefined
        : value.baseOid === undefined && value.commitOid === undefined;
  if (!valid) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Invalid OID parameters for change kind" });
  }
}

const previewFileDiffSchema = z
  .object({
    path: z.string().min(1),
    kind: z.enum(["staged", "working", "branch", "commit"]),
    baseOid: gitOidSchema.optional(),
    commitOid: gitOidSchema.optional(),
  })
  .strict()
  .superRefine(validateDiffTarget);

const previewChangeAssetSchema = z
  .object({
    path: z.string().min(1),
    kind: z.enum(["staged", "working", "branch", "commit"]),
    baseOid: gitOidSchema.optional(),
    commitOid: gitOidSchema.optional(),
    side: z.enum(["old", "new"]),
    version: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .superRefine(validateDiffTarget);

const previewResetChangeSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(["staged", "working"]),
});

function resolveProjectMainBranch(
  terminalSessionManager: TerminalSessionManager,
  projectId: string,
): string | null {
  const parentId = terminalSessionManager.resolveParentProjectId(projectId);
  return terminalSessionManager.getProject(parentId)?.mainBranch ?? null;
}

function resolveProjectPreviewContext(
  terminalSessionManager: TerminalSessionManager,
  projectId: string,
) {
  const project = terminalSessionManager.getProject(projectId);
  if (!project) {
    const context = terminalSessionManager.getProjectContext(projectId);
    throw new TerminalPreviewError(
      context ? "Terminal project context is unavailable" : "Terminal project not found",
      context ? 409 : 404,
      context ? "terminal_preview_project_context_unavailable" : "terminal_preview_project_not_found",
    );
  }
  return { project };
}

function handlePreviewError(req: Request, res: Response, error: unknown) {
  if (error instanceof TerminalPreviewError) {
    if (error.statusCode === 409) {
      const mutation = ["PUT", "PATCH", "DELETE"].includes(req.method)
        || req.route?.path === "/project/:id/preview/git-change/reset";
      // Stale diffs and pane layouts ask the client to refresh. Warnings feed the incident ledger.
      const refreshRequired =
        (req.method === "GET" && error.code === "terminal_preview_stale_diff") ||
        (req.method === "POST" && error.code === "terminal_file_link_panel_context_stale");
      const level = refreshRequired ? "info" : "warn";
      terminalPreviewLogger[level](
        mutation ? "terminal-preview.file.mutation.conflict" : "terminal-preview.read.conflict",
        {
          message: mutation ? "Terminal preview file mutation conflict" : "Terminal preview read conflict",
          statusCode: error.statusCode,
          operation: req.route?.path,
          method: req.method,
          reason: error.code ?? "conflict",
        },
      );
    }
    res.status(error.statusCode).json({
      message: error.message,
      ...(error.code ? { code: error.code } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
    return;
  }
  terminalPreviewLogger.error("terminal-preview.request.failed", {
    message: "Terminal preview request failed",
    error,
  });
  res.status(500).json({ message: "Terminal preview request failed", error: String(error) });
}

function createRequestAbortScope(req: Request, res: Response): {
  signal: AbortSignal;
  dispose: () => void;
} {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const abortIfIncomplete = (): void => {
    if (!res.writableEnded) abort();
  };
  req.once("aborted", abort);
  res.once("close", abortIfIncomplete);
  return {
    signal: controller.signal,
    dispose: () => {
      req.off("aborted", abort);
      res.off("close", abortIfIncomplete);
    },
  };
}

export function registerTerminalPreviewRoutes(
  router: Router,
  terminalSessionManager: TerminalSessionManager,
): void {
  router.post("/project/:id/preview/resolve-link", async (req, res) => {
    const parsed = previewFileLinkSchema.safeParse(req.body);
    if (!parsed.success) {
      const flattened = parsed.error.flatten();
      res.status(400).json({
        message: "Invalid file link",
        ...(flattened.fieldErrors.path?.length ? { code: "terminal_file_link_invalid_path" } : {}),
        errors: flattened,
      });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      const session = terminalSessionManager.getSession(parsed.data.terminalSessionId);
      if (!session || session.projectId !== project.id) {
        throw new TerminalPreviewError(
          "Terminal does not belong to this project",
          404,
          "terminal_file_link_session_not_in_project",
        );
      }
      const absoluteOrHome = path.isAbsolute(parsed.data.path) || parsed.data.path.startsWith("~/");
      if (parsed.data.path.trim().length > 0 && !parsed.data.panelId && !absoluteOrHome &&
        terminalSessionManager.listPanels(session.id).length > 1) {
        throw new TerminalPreviewError(
          "Refresh the terminal panel layout before opening a relative file path",
          409,
          "terminal_file_link_panel_context_stale",
        );
      }
      const panel = parsed.data.panelId ? terminalSessionManager.getPanel(parsed.data.panelId) : undefined;
      if (parsed.data.panelId && (!panel || panel.terminalSessionId !== session.id)) {
        throw new TerminalPreviewError("Terminal panel not found", 404, "terminal_file_link_panel_not_found");
      }
      res.json(await resolveTerminalFileLink({
        projectId: project.id,
        projectPath: project.path,
        cwd: panel?.cwd ?? session.cwd,
        requestedPath: parsed.data.path,
        context: parsed.data.context,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/files/search", async (req, res) => {
    const parsed = previewFileSearchSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await searchPreviewFiles({
        projectId: project.id,
        projectPath: project.path,
        query: parsed.data.q,
        limit: parsed.data.limit,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/folders/search", async (req, res) => {
    const parsed = previewFileSearchSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await searchPreviewFolders({
        projectId: project.id,
        projectPath: project.path,
        query: parsed.data.q,
        limit: parsed.data.limit,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/content/search", async (req, res) => {
    const parsed = previewFileSearchSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    const abortScope = createRequestAbortScope(req, res);
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await searchPreviewContent({
        projectId: project.id,
        projectPath: project.path,
        query: parsed.data.q,
        limit: parsed.data.limit,
        signal: abortScope.signal,
      }));
    } catch (error) {
      if (abortScope.signal.aborted) return;
      handlePreviewError(req, res, error);
    } finally {
      abortScope.dispose();
    }
  });

  router.post("/project/:id/preview/search-index/refresh", (req, res) => {
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      clearPreviewFileSearchCache(project.id);
      res.status(204).send();
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/file", async (req, res) => {
    const parsed = previewFileSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await readPreviewFile({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.put("/project/:id/preview/file", async (req, res) => {
    const parsed = previewSaveFileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request body", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await savePreviewFile({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
        content: parsed.data.content,
        expectedMtimeMs: parsed.data.expectedMtimeMs,
        overwrite: parsed.data.overwrite,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.delete("/project/:id/preview/file", async (req, res) => {
    const parsed = previewDeleteFileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request body", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await deletePreviewFile({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
        expectedMtimeMs: parsed.data.expectedMtimeMs,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.patch("/project/:id/preview/file/path", async (req, res) => {
    const parsed = previewRenameFileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request body", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await renamePreviewFile({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
        nextRequestedPath: parsed.data.nextPath,
        expectedMtimeMs: parsed.data.expectedMtimeMs,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/asset", async (req, res) => {
    const parsed = previewFileSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      const payload = await readPreviewAsset({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
      });
      res.status(200).type(payload.mimeType).set("Cache-Control", payload.cacheControl).send(payload.content);
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.all("/project/:id/preview/pdf", async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.status(405).set("Allow", "GET, HEAD").json({ message: "Method not allowed" });
      return;
    }
    const parsed = previewFileSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    let pdf: Awaited<ReturnType<typeof openPreviewPdf>> | undefined;
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      pdf = await openPreviewPdf(project.path, parsed.data.path);
      res.status(200).set({
        "Content-Type": pdf.mimeType,
        "Content-Length": String(pdf.size),
        "Content-Disposition": "inline",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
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
      handlePreviewError(req, res, error);
    } finally {
      await pdf?.handle.close().catch(() => undefined);
    }
  });

  router.get("/project/:id/preview/git-changes", async (req, res) => {
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await getPreviewGitChanges({ projectId: project.id, projectPath: project.path }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/git-branch-changes", async (req, res) => {
    const parsed = previewBranchChangesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      const mainBranch = resolveProjectMainBranch(terminalSessionManager, project.id);
      res.json(await getPreviewGitBranchChanges({
        projectId: project.id,
        projectPath: project.path,
        mainBranch,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/git-branch-commits", async (req, res) => {
    const parsed = previewBranchCommitsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      const mainBranch = resolveProjectMainBranch(terminalSessionManager, project.id);
      res.json(await getPreviewGitBranchCommits({
        projectId: project.id,
        projectPath: project.path,
        mainBranch,
        commitOid: parsed.data.commitOid,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/change-asset", async (req, res) => {
    const parsed = previewChangeAssetSchema.safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ message: "Invalid change asset query" }); return; }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      const mainBranch = resolveProjectMainBranch(terminalSessionManager, project.id);
      const payload = await readPreviewChangeAsset({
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
      res.type(payload.mimeType).set("Cache-Control", "no-store").send(payload.content);
    } catch (error) { handlePreviewError(req, res, error); }
  });

  router.get("/project/:id/preview/file-diff", async (req, res) => {
    const parsed = previewFileDiffSchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      const mainBranch = resolveProjectMainBranch(terminalSessionManager, project.id);
      res.json(await getPreviewFileDiff({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
        changeKind: parsed.data.kind,
        mainBranch,
        baseOid: parsed.data.baseOid,
        commitOid: parsed.data.commitOid,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.post("/project/:id/preview/git-change/reset", async (req, res) => {
    const parsed = previewResetChangeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request body", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await resetPreviewGitChange({
        projectId: project.id,
        projectPath: project.path,
        requestedPath: parsed.data.path,
        changeKind: parsed.data.kind,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });

  router.get("/project/:id/preview/directory", async (req, res) => {
    const parsed = previewDirectorySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid request query", errors: parsed.error.flatten() });
      return;
    }
    try {
      const { project } = resolveProjectPreviewContext(terminalSessionManager, req.params.id);
      res.json(await listPreviewDirectory({
        projectId: project.id,
        projectPath: project.path,
        relativePath: parsed.data.path,
        limit: parsed.data.limit,
      }));
    } catch (error) {
      handlePreviewError(req, res, error);
    }
  });
}
