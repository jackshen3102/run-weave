import { toProjectContextPayload } from "../../../terminal/application/payloads";
import { runWorktreeBatchCleanup } from "../../../terminal/workspace-service/worktree-batch-cleanup";
import { WorktreeCreationService } from "../../../terminal/workspace-service/worktree-creation";
import { WorktreeGovernanceService } from "../../../terminal/workspace-service/worktree-governance";
import { WorktreeProvisionError } from "../../../terminal/workspace-service/worktree-provisioner";
import { WorktreeRecycleService } from "../../../terminal/workspace-service/worktree-recycle";
import type { PtyService } from "../../../terminal/runtime/pty-service";
import type { Router } from "express";
import {
  isAgentProviderId,
  type AgentProviderId,
} from "@runweave/shared/agent-providers";
import type {
  TerminalProjectContextBranchStatus,
} from "@runweave/shared/terminal/project-context";
import { z } from "zod";
import { BranchUpdatesTargetChangedError, HomeBranchStatusService } from "../../../terminal/git/home-branch-status";
import type {
  TerminalSessionManager,
} from "../../../terminal/manager/manager";
import { logger } from "../../../logging/index";
import type { TerminalActivityDependencies } from "../../../terminal/runtime/activity-events";
import type { TerminalRuntimeRegistry } from "../../../terminal/runtime/registry";
import type { TerminalEventService } from "../../../terminal/state/terminal-event-service";
import type { TerminalStateService } from "../../../terminal/state/terminal-state-service";
import type { TmuxOutputWatcher } from "../../../terminal/tmux/output-watcher";
import type { TmuxService } from "../../../terminal/tmux/service";
import type { AgentProfilesService } from "../../../agent-profiles/service";
import {
  TerminalWorktreeDeletionError,
  TerminalWorktreeDeletionService,
  type TerminalWorktreeDeletionOwnerHooks,
} from "../../../terminal/workspace-service/worktree-deletion";

const terminalProjectContextLogger = logger.child({
  component: "terminal-project-context",
});

const updateProjectContextSchema = z
  .object({ pinned: z.boolean() })
  .strict();

export function registerTerminalProjectContextRoutes(
  router: Router,
  terminalSessionManager: TerminalSessionManager,
  options?: {
    ptyService?: PtyService;
    runtimeRegistry?: TerminalRuntimeRegistry;
    terminalStateService?: TerminalStateService;
    terminalEventService?: TerminalEventService;
    tmuxService?: TmuxService;
    tmuxOutputWatcher?: TmuxOutputWatcher;
    activity?: TerminalActivityDependencies;
    ownerHooks?: TerminalWorktreeDeletionOwnerHooks;
    agentProfilesService?: AgentProfilesService;
  },
): void {
  const branchStatusService = new HomeBranchStatusService();
  const deletionService = new TerminalWorktreeDeletionService({
    terminalSessionManager,
    runtimeRegistry: options?.runtimeRegistry,
    terminalStateService: options?.terminalStateService,
    terminalEventService: options?.terminalEventService,
    tmuxService: options?.tmuxService,
    tmuxOutputWatcher: options?.tmuxOutputWatcher,
    activity: options?.activity,
    ownerHooks: options?.ownerHooks,
  });

  const governance = new WorktreeGovernanceService(
    terminalSessionManager,
    options?.terminalStateService,
  );
  const creation = new WorktreeCreationService(
    terminalSessionManager,
    options ?? {},
    governance,
  );
  const recycleService = new WorktreeRecycleService(
    terminalSessionManager,
    options ?? {},
  );
  const launchAgentSchema = z
    .string()
    .refine(
      (value): value is "none" | AgentProviderId =>
        value === "none" || isAgentProviderId(value),
      { message: "Invalid launchAgent" },
    );
  const creationSchema = z.object({
    operationId: z.string().uuid(), name: z.string().transform(value => value.normalize("NFC")).pipe(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u)),
    branch: z.string().min(1).max(255).optional(), baseRef: z.string().max(512).optional(),
    checkoutExistingBranch: z.boolean().optional(), runSetup: z.boolean().optional(),
    approvedSetupRevision: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    launchAgent: launchAgentSchema.optional(),
    launchProfileId: z.string().trim().min(1).max(80).optional(),
  }).strict().refine(value => value.checkoutExistingBranch === true || Boolean(value.baseRef?.trim()), {
    message: "baseRef is required when creating a new branch",
    path: ["baseRef"],
  });
  const batchCleanupSchema = z.object({
    operationId: z.string().uuid(),
    childProjectIds: z.array(z.string().min(1).max(2_000)).max(100),
    forceConfirmedProjectIds: z.array(z.string().min(1).max(2_000)).max(100).optional(),
    deleteMergedLocalBranches: z.boolean().optional(),
    pruneMetadata: z.boolean().optional(),
  }).strict();
  const recycleSchema = z.object({
    operationId: z.string().uuid(),
    newBranch: z.string().trim().min(1).max(255),
    baseRef: z.string().trim().min(1).max(512),
    fetchBase: z.boolean().optional(),
    deletePreviousBranch: z.boolean().optional(),
    closeIdleTerminals: z.boolean().optional(),
    runSetup: z.boolean().optional(),
    approvedSetupRevision: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    launchAgent: launchAgentSchema.optional(),
    launchProfileId: z.string().trim().min(1).max(80).optional(),
  }).strict();
  const creationError = (res: import("express").Response, error: unknown) => {
    if (error instanceof WorktreeProvisionError) res.status(error.statusCode).json({ message: error.message });
    else {
      terminalProjectContextLogger.error("terminal.worktree.create.failed", { error });
      res.status(500).json({ message: "Worktree operation unavailable" });
    }
  };
  router.get("/project/:parentProjectId/worktree-governance", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = z
      .object({ includeDiskUsage: z.enum(["true", "false"]).optional() })
      .strict()
      .safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid worktree governance query" });
      return;
    }
    try {
      res.json(
        await governance.inspect(req.params.parentProjectId, {
          includeDiskUsage: parsed.data.includeDiskUsage === "true",
        }),
      );
    } catch (error) {
      creationError(res, error);
    }
  });
  router.post("/project/:parentProjectId/worktree-cleanup-batch", async (req, res) => {
    const parsed = batchCleanupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        message: "Invalid Worktree batch cleanup request",
        errors: parsed.error.flatten(),
      });
      return;
    }
    try {
      res.json(
        await runWorktreeBatchCleanup(
          terminalSessionManager,
          deletionService,
          req.params.parentProjectId,
          parsed.data,
        ),
      );
    } catch (error) {
      creationError(res, error);
    }
  });
  router.post(
    "/project/:parentProjectId/contexts/:childProjectId/recycle",
    async (req, res) => {
      const parsed = recycleSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          message: "Invalid Worktree recycle request",
          errors: parsed.error.flatten(),
        });
        return;
      }
      try {
        res.status(200).json(
          await recycleService.recycle(
            req.params.parentProjectId,
            req.params.childProjectId,
            parsed.data,
          ),
        );
      } catch (error) {
        creationError(res, error);
      }
    },
  );
  router.get("/project/:parentProjectId/worktree-create-preview", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try { res.json(await creation.preview(req.params.parentProjectId)); }
    catch (error) { creationError(res, error); }
  });
  router.post("/project/:parentProjectId/contexts", async (req, res) => {
    const parsed = creationSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ message: "Invalid Worktree creation request", errors: parsed.error.flatten() }); return; }
    try { res.status(201).json(await creation.create(req.params.parentProjectId, parsed.data)); }
    catch (error) { creationError(res, error); }
  });

  router.get("/project/:projectId/branch-updates", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const parsed = z.object({ refresh: z.enum(["true", "false"]).optional() }).strict().safeParse(req.query);
    if (!parsed.success) { res.status(400).json({ message: "Invalid branch updates request" }); return; }
    const project = terminalSessionManager.getProject(req.params.projectId);
    if (!project) {
      res.status(terminalSessionManager.getProjectContext(req.params.projectId) ? 409 : 404)
        .json({ message: "Branch updates target unavailable" }); return;
    }
    if (!project.path) { res.status(409).json({ message: "Project path unavailable" }); return; }
    const directory = project.path;
    const mainBranch = terminalSessionManager.getProject(terminalSessionManager.resolveParentProjectId(project.id))?.mainBranch ?? null;
    try {
      const value = await branchStatusService.branchUpdates({ kind: "project", projectId: project.id, path: directory }, parsed.data.refresh === "true", mainBranch);
      if (terminalSessionManager.getProject(project.id)?.path !== directory
        || (terminalSessionManager.getProject(terminalSessionManager.resolveParentProjectId(project.id))?.mainBranch ?? null) !== mainBranch) throw new BranchUpdatesTargetChangedError();
      res.json(value);
    } catch (error) {
      res.status(error instanceof BranchUpdatesTargetChangedError ? 409 : 503).json({
        message: error instanceof BranchUpdatesTargetChangedError ? "读取目标已变化，请重新打开" : "主分支更新暂不可用",
        code: error instanceof BranchUpdatesTargetChangedError ? "branch_updates_target_changed" : "branch_updates_unavailable",
      });
    }
  });

  router.get("/project/:parentProjectId/contexts", async (req, res) => {
    const contexts = await terminalSessionManager.refreshProjectContexts(
      req.params.parentProjectId,
    );
    if (!contexts) {
      res.status(404).json({ message: "Terminal project not found" });
      return;
    }
    res.json(contexts.map(toProjectContextPayload));
  });

  // Git network work is separate from the frequently refreshed context list.
  router.post("/project/:parentProjectId/contexts/branch-status", async (req, res) => {
    const parsed = z.object({
      projectIds: z.array(z.string().min(1).max(2_000)).max(100),
    }).strict().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid branch status request" });
      return;
    }
    const contexts = await terminalSessionManager.refreshProjectContexts(req.params.parentProjectId);
    if (!contexts) {
      res.status(404).json({ message: "Terminal project not found" });
      return;
    }
    const mainBranch = terminalSessionManager.getProject(req.params.parentProjectId)?.mainBranch ?? null;
    const ids = new Set(parsed.data.projectIds);
    const statuses = await Promise.all(contexts.filter((context) => ids.has(context.projectId))
      .map(async (context): Promise<TerminalProjectContextBranchStatus> => {
        const identity = { projectId: context.projectId, path: context.path, head: context.head };
        if (!context.path || context.availability !== "available") {
          return { ...identity, state: "unavailable" };
        }
        const { state, baseBranch, behind, checkedAt } =
          await branchStatusService.status(context.projectId, context.path, false, mainBranch);
        return { ...identity, state, baseBranch, behind, checkedAt };
      }));
    res.json({ statuses });
  });

  router.patch(
    "/project/:parentProjectId/contexts/:childProjectId",
    async (req, res) => {
      const parsed = updateProjectContextSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          message: "Invalid request body",
          errors: parsed.error.flatten(),
        });
        return;
      }
      const context = await terminalSessionManager.setProjectContextPinned(
        req.params.parentProjectId,
        req.params.childProjectId,
        parsed.data.pinned,
      );
      if (!context) {
        res.status(404).json({ message: "Terminal project context not found" });
        return;
      }
      res.json(toProjectContextPayload(context));
    },
  );

  router.delete(
    "/project/:parentProjectId/contexts/:childProjectId",
    async (req, res) => {
      try {
        const result = await deletionService.delete(
          req.params.parentProjectId,
          req.params.childProjectId,
        );
        if (result.cleanupWarnings.length > 0) {
          res.status(200).json(result);
        } else {
          res.status(204).send();
        }
      } catch (error) {
        if (error instanceof TerminalWorktreeDeletionError) {
          res.status(error.statusCode).json({
            message: error.message,
            ...(error.code ? { code: error.code } : {}),
          });
          return;
        }
        terminalProjectContextLogger.error("terminal.worktree.delete.failed", {
          message: "Worktree deletion failed",
          parentProjectId: req.params.parentProjectId,
          childProjectId: req.params.childProjectId,
          error,
        });
        res.status(500).json({ message: "Worktree deletion failed" });
      }
    },
  );
}
