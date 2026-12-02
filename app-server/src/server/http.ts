import { normalizeAgentProviderId } from "@runweave/shared/agent-providers";
import type { AgyConversationReader } from "../agy/conversation-reader.js";
import type { AgyQuotaService } from "../agy/quota.js";
import type { CodexQuotaService } from "../codex/quota.js";
import { emptyAgyQuota } from "@runweave/shared/app-server/agy-quota";
import { emptyCodexQuota } from "@runweave/shared/app-server/codex-quota";
import { createThreadReaders } from "../agents/thread-readers.js";
import { PiSessionReader } from "../pi/session-reader.js";
import type { ThreadPreviewReader } from "../agents/thread-previews.js";
import type { ConversationReader } from "../agents/conversation-reader.js";
import type { ClaudeConversationReader } from "../claude/conversation-reader.js";
import { ConversationReadError } from "../agents/conversation-source.js";
import { createAgyAppServerProvider } from "../providers/agy.js";
import { createClaudeAppServerProvider } from "../providers/claude.js";
import { createCodexAppServerProvider } from "../providers/codex.js";
import { createPiAppServerProvider } from "../providers/pi.js";
import { AppServerProviderRegistry } from "../providers/registry.js";
import { createTraexAppServerProvider } from "../providers/traex.js";
import type { AppServerConversationQuery } from "@runweave/shared/terminal/conversation";
import express from "express";
import { z } from "zod";
import type {
  AppServerAgentKind,
  AppServerAgentRunStatus,
  AppServerEventListResponse,
  AppServerSyncStatusResponse,
  AppServerThreadListResponse,
  AppServerThreadResponse,
  CreateAppServerEventRequest,
} from "@runweave/shared/app-server-events";
import {
  APP_SERVER_PROTOCOL_VERSION,
  APP_SERVER_SERVICE_NAME,
} from "../singleton.js";
import { rejectNonLoopbackOrigin, requireBearerToken } from "../auth.js";
import type { AppServerEventCenter } from "../events/center.js";
import type { TraeThreadLifecycleReader } from "../trae/lifecycle-reader.js";
import type { CodexThreadDetailReader } from "../codex/client.js";
import type { RuntimeStatusReport } from "@runweave/shared/runtime-status";

const MAX_EVENTS_LIMIT = 500;
const MAX_STATE_LIMIT = 500;

const sourceSchema = z
  .object({
    app: z.enum([
      "app-server",
      "backend",
      "electron",
      "cli",
      "hook",
      "unknown",
    ]),
    instanceId: z.string().trim().min(1),
    pid: z.number().int().positive().optional(),
  })
  .strict();

const scopeSchema = z
  .object({
    projectId: z.string().trim().min(1).nullable().optional(),
    terminalSessionId: z.string().trim().min(1).nullable().optional(),
    terminalPanelId: z.string().trim().min(1).nullable().optional(),
    terminalTmuxPaneId: z.string().trim().min(1).nullable().optional(),
    runId: z.string().trim().min(1).nullable().optional(),
    cwd: z.string().trim().min(1).nullable().optional(),
  })
  .strict();

const eventRequestSchema = z
  .object({
    kind: z
      .string()
      .trim()
      .min(1)
      .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/),
    source: sourceSchema,
    scope: scopeSchema.optional(),
    dedupeKey: z.string().trim().min(1).nullable().optional(),
    correlationId: z.string().trim().min(1).nullable().optional(),
    payload: z.custom<unknown>((value) => value !== undefined, {
      message: "payload is required",
    }),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.kind === "agent.hook" || value.kind === "agent.completion") &&
      !value.scope?.terminalSessionId
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope", "terminalSessionId"],
        message: "terminalSessionId is required for hook events",
      });
    }
    if (
      (value.kind === "agent.hook" || value.kind === "agent.completion") &&
      (!value.payload ||
        typeof value.payload !== "object" ||
        Array.isArray(value.payload))
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["payload"],
        message: "hook payload must be an object",
      });
    }
    if (value.kind === "agent.completion") {
      const payload = value.payload as Record<string, unknown>;
      if (
        String(payload.source) !== "unknown" &&
        normalizeAgentProviderId(String(payload.source)) === null
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["payload", "source"],
          message: "invalid hook source",
        });
      }
      if (
        !["hook_stop", "notify", "ai_process_exit", "manual"].includes(
          String(payload.completionReason),
        )
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["payload", "completionReason"],
          message: "invalid completion reason",
        });
      }
    }
  });

export function createHttpApp(options: {
  eventCenter: AppServerEventCenter;
  token: string;
  version: string;
  serviceInstanceId: string;
  devSessionId: string | null;
  sourceRevision: string | null;
  traeLifecycleReader: TraeThreadLifecycleReader;
  piSessionReader?: PiSessionReader;
  codexThreadDetailReader: CodexThreadDetailReader;
  codexQuota?: CodexQuotaService;
  agyQuota?: AgyQuotaService;
  threadPreviews?: ThreadPreviewReader;
  conversations?: ConversationReader;
  claudeConversationReader?: ClaudeConversationReader;
  agyConversationReader?: AgyConversationReader;
  providerRegistry?: AppServerProviderRegistry;
  getRuntimeStatusReport: () => RuntimeStatusReport;
}): express.Express {
  const piSessionReader = options.piSessionReader ?? new PiSessionReader();
  const providerRegistry =
    options.providerRegistry ??
    new AppServerProviderRegistry([
      createCodexAppServerProvider({
        threadDetailReader: options.codexThreadDetailReader,
        quotaService: options.codexQuota,
      }),
      createAgyAppServerProvider({
        conversationReader: options.agyConversationReader,
        quotaService: options.agyQuota,
      }),
      createTraexAppServerProvider({
        lifecycleReader: options.traeLifecycleReader,
      }),
      createClaudeAppServerProvider({
        conversationReader: options.claudeConversationReader,
      }),
      createPiAppServerProvider({
        sessionReader: piSessionReader,
      }),
    ]);
  const threadReader = createThreadReaders({
    ...options,
    piSessionReader,
    registry: providerRegistry,
  });
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use(rejectNonLoopbackOrigin);

  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      service: APP_SERVER_SERVICE_NAME,
      environment: configuration().context,
      protocolVersion: APP_SERVER_PROTOCOL_VERSION,
      pid: process.pid,
      version: options.version,
      serviceInstanceId: options.serviceInstanceId,
      ...(options.devSessionId ? { devSessionId: options.devSessionId } : {}),
      ...(options.sourceRevision
        ? { sourceRevision: options.sourceRevision }
        : {}),
      capabilities: [
        "event-center-v1",
        "dev-session-identity-v1",
        "provider-thread-lifecycle-v1",
        "thread-detail-v1",
        "thread-preview-v1",
        ...(options.conversations ? ["thread-conversation-v1", "thread-supervision-context-v1"] : []),
      ],
    });
  });

  app.get("/readyz", (_req, res) => {
    res.json({ ready: true });
  });

  app.use(requireBearerToken(options.token));

  app.get("/providers/:provider/quota", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.query.refresh !== undefined && req.query.refresh !== "1") {
      res.status(400).json({ message: "Invalid refresh query" });
      return;
    }
    const adapter = providerRegistry.resolve(req.params.provider);
    if (!adapter?.readQuota) {
      res.status(404).json({ message: "Provider quota unsupported" });
      return;
    }
    res.json(await adapter.readQuota(req.query.refresh === "1"));
  });

  app.get("/codex/quota", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.query.refresh !== undefined && req.query.refresh !== "1") {
      res.status(400).json({ message: "Invalid refresh query" });
      return;
    }
    res.json(
      (await providerRegistry.get("codex")?.readQuota?.(req.query.refresh === "1")) ??
        emptyCodexQuota("unsupported"),
    );
  });

  app.get("/agy/quota", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.query.refresh !== undefined && req.query.refresh !== "1") {
      res.status(400).json({ message: "Invalid refresh query" });
      return;
    }
    res.json(
      (await providerRegistry.get("agy")?.readQuota?.(req.query.refresh === "1")) ??
        emptyAgyQuota("unsupported"),
    );
  });

  app.get("/runtime-status", (_req, res) => {
    res.json(options.getRuntimeStatusReport());
  });

  app.post("/events", async (req, res) => {
    const parsed = eventRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        message: "Invalid request body",
        errors: parsed.error.flatten(),
      });
      return;
    }

    const request = parsed.data as CreateAppServerEventRequest;
    const result = await options.eventCenter.record(request);
    res.status(result.created ? 201 : 200).json({ event: result.event });
  });

  app.get("/events", (req, res) => {
    const parsed = parseEventsQuery(req.query);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }

    const response: AppServerEventListResponse = {
      events: options.eventCenter.listAfter(parsed.value),
      latestEventId: options.eventCenter.getLatestId(),
    };
    res.json(response);
  });

  app.get("/events/latest", (_req, res) => {
    res.json({ latestEventId: options.eventCenter.getLatestId() });
  });

  app.get("/threads", (req, res) => {
    const parsed = parseStateQuery(req.query);
    if (!parsed.ok) {
      res.status(400).json({ message: parsed.message });
      return;
    }
    const response: AppServerThreadListResponse = {
      threads: options.eventCenter.getStateStore().listThreads(parsed.value),
      latestEventId: options.eventCenter.getLatestId(),
    };
    res.json(response);
  });

  app.get("/threads/previews", (req, res) => {
    const parsed = z.array(z.string().trim().min(1).max(200)).max(100)
      .safeParse(req.query.threadId === undefined ? [] :
        Array.isArray(req.query.threadId) ? req.query.threadId : [req.query.threadId]);
    if (!parsed.success) {
      res.status(400).json({ message: "Invalid thread IDs" });
      return;
    }
    if (!options.threadPreviews) {
      res.status(503).json({ message: "Thread previews unavailable" });
      return;
    }
    const store = options.eventCenter.getStateStore();
    const threads = [...new Set(parsed.data)].flatMap((id) => {
      const thread = store.getThread(id);
      // Codex can verify its own transcript identity even before a hook registers it.
      // This read-only fallback never fabricates lifecycle events or state records.
      return [thread ?? { threadId: id, agent: "codex" as const }];
    });
    res.json({ previews: options.threadPreviews.read(threads) });
  });

  app.get("/threads/:threadId", async (req, res, next) => {
    const thread = options.eventCenter
      .getStateStore()
      .getThread(req.params.threadId);
    if (!thread) {
      res.status(404).json({ message: "Thread not found" });
      return;
    }
    try {
      const detail = await threadReader(thread).summary(thread);
      const response: AppServerThreadResponse = { thread, detail };
      res.json(response);
    } catch (error) {
      if (error instanceof ConversationReadError) {
        res.status(error.status).json({ code: error.code, message: error.message });
        return;
      }
      next(error);
    }
  });

  app.get("/threads/:threadId/supervision-context", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // qs caps repeated parameters at 20; this endpoint accepts up to 64 IDs.
    const query = new URL(req.originalUrl, "http://localhost").searchParams;
    const ids = query.getAll("messageId");
    if ([...query.keys()].some((key) => key !== "messageId") || ids.length > 64 || ids.some((id) => id.length > 200)) {
      res.status(400).json({ code: "INVALID_REQUEST", message: "无效监控来源引用" }); return;
    }
    try {
      if (!options.conversations) throw new Error("reader unavailable");
      const thread = options.eventCenter.getStateStore().getThread(req.params.threadId);
      res.json(await options.conversations.readSupervision(thread ?? { agent: "codex", threadId: req.params.threadId }, ids));
    } catch (error) {
      res.status(error instanceof ConversationReadError ? error.status : 503).json({
        code: error instanceof ConversationReadError ? error.code : "CONTEXT_UNAVAILABLE",
        message: error instanceof ConversationReadError ? error.message : "监控上下文暂不可读",
      });
    }
  });

  app.get("/threads/:threadId/analysis-evidence", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const query = z.object({ cursor: z.string().max(1024).optional() }).strict().safeParse(req.query);
    if (!query.success) { res.status(400).json({ code: "INVALID_REQUEST" }); return; }
    const thread = options.eventCenter.getStateStore().getThread(req.params.threadId);
    if (!thread || !options.conversations) { res.status(404).json({ code: "THREAD_NOT_FOUND" }); return; }
    try { res.json(await options.conversations.readAnalysis(thread, query.data.cursor)); }
    catch (error) { res.status(error instanceof ConversationReadError ? error.status : 503).json({ code: error instanceof ConversationReadError ? error.code : "SOURCE_UNAVAILABLE" }); }
  });

  app.get("/threads/:threadId/conversation", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const query = z.object({
      handoffCwd: z.string().min(1).max(8192).optional(),
      metricsOnly: z.literal("1").optional(),
      includeActions: z.enum(["1", "true", "0", "false"]).optional(),
      provider: z.enum(["claude", "codex", "trae", "traecli", "traex", "pi", "agy", "unknown"]).optional(),
    }).strict().safeParse(req.query);
    if (!query.success) {
      res.status(400).json({ code: "INVALID_REQUEST", message: "无效会话来源参数" }); return;
    }
    const provider: AppServerConversationQuery["provider"] = query.data.provider;
    const includeActions = query.data.includeActions === "1" || query.data.includeActions === "true";
    const thread = options.eventCenter.getStateStore().getThread(req.params.threadId);
    const sameTraeReader = thread && provider && options.traeLifecycleReader.supports(thread.agent)
      && options.traeLifecycleReader.supports(provider);
    if (thread && provider && thread.agent !== provider && !sameTraeReader) {
      res.status(409).json({ code: "CONVERSATION_TARGET_CHANGED", message: "会话来源已变化" }); return;
    }
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", cancel);
    try {
      if (!options.conversations) throw new Error("conversation reader unavailable");
      // Historical rollouts may outlive event retention or predate hook registration.
      // Reading their verified source must not create lifecycle events or ThreadRef state.
      const response = await options.conversations.read(
        thread ? { ...thread, agent: provider ?? thread.agent }
          : { agent: provider ?? "codex", threadId: req.params.threadId }, controller.signal, query.data.handoffCwd,
        { includeActions, metricsOnly: query.data.metricsOnly === "1" },
      );
      if (controller.signal.aborted) return;
      if (!thread && response.availability === "source_missing") {
        res.status(404).json({ code: "THREAD_NOT_FOUND", message: "会话不存在" }); return;
      }
      res.json(response);
    } catch (error) {
      if (!controller.signal.aborted) res.status(error instanceof ConversationReadError ? error.status : 503).json({
        code: error instanceof ConversationReadError ? error.code : "CONVERSATION_UNAVAILABLE",
        message: error instanceof ConversationReadError ? error.message : "会话读取暂不可用",
      });
    } finally { res.off("close", cancel); }
  });

  app.get("/threads/:threadId/detail", async (req, res, next) => {
    const thread = options.eventCenter
      .getStateStore()
      .getThread(req.params.threadId);
    if (!thread) {
      res.status(404).json({ message: "Thread not found" });
      return;
    }
    try {
      const response = await threadReader(thread).detail(thread);
      res.json(response);
    } catch (error) {
      if (error instanceof ConversationReadError) {
        res.status(error.status).json({ code: error.code, message: error.message });
        return;
      }
      next(error);
    }
  });

  app.get("/sync/status", (_req, res) => {
    const response: AppServerSyncStatusResponse =
      options.eventCenter.getSyncStatus();
    res.json(response);
  });

  return app;
}

export function parseEventsQuery(query: {
  after?: unknown;
  kind?: unknown;
  limit?: unknown;
}):
  | {
      ok: true;
      value: { after: string | null; kinds: string[]; limit: number };
    }
  | { ok: false; message: string } {
  const after = typeof query.after === "string" ? query.after.trim() : "";
  if (after && !/^\d+$/.test(after)) {
    return { ok: false, message: "after must be a numeric event id" };
  }

  const rawLimit = typeof query.limit === "string" ? query.limit.trim() : "";
  const limit = rawLimit ? Number(rawLimit) : 100;
  if (!Number.isInteger(limit) || limit < 1) {
    return { ok: false, message: "limit must be a positive integer" };
  }

  const rawKinds = Array.isArray(query.kind) ? query.kind : [query.kind];
  const kinds = rawKinds
    .filter((kind): kind is string => typeof kind === "string")
    .map((kind) => kind.trim())
    .filter(Boolean);

  return {
    ok: true,
    value: {
      after: after || null,
      kinds,
      limit: Math.min(limit, MAX_EVENTS_LIMIT),
    },
  };
}

function parseStateQuery(query: {
  projectId?: unknown;
  terminalSessionId?: unknown;
  terminalPanelId?: unknown;
  agent?: unknown;
  status?: unknown;
  after?: unknown;
  limit?: unknown;
}):
  | {
      ok: true;
      value: {
        projectId: string | null;
        terminalSessionId: string | null;
        terminalPanelId: string | null;
        agent: AppServerAgentKind | null;
        status: AppServerAgentRunStatus | null;
        after: string | null;
        limit: number;
      };
    }
  | { ok: false; message: string } {
  const after = typeof query.after === "string" ? query.after.trim() : "";
  if (after && !/^\d+$/.test(after)) {
    return { ok: false, message: "after must be a numeric event id" };
  }

  const rawLimit = typeof query.limit === "string" ? query.limit.trim() : "";
  const limit = rawLimit ? Number(rawLimit) : 100;
  if (!Number.isInteger(limit) || limit < 1) {
    return { ok: false, message: "limit must be a positive integer" };
  }

  const rawAgent = readOptionalString(query.agent);
  if (rawAgent && !isAgentKind(rawAgent)) {
    return { ok: false, message: "agent is invalid" };
  }
  const agent = rawAgent as AppServerAgentKind | null;

  const rawStatus = readOptionalString(query.status);
  if (rawStatus && !isRunStatus(rawStatus)) {
    return { ok: false, message: "status is invalid" };
  }
  const status = rawStatus as AppServerAgentRunStatus | null;

  return {
    ok: true,
    value: {
      projectId: readOptionalString(query.projectId),
      terminalSessionId: readOptionalString(query.terminalSessionId),
      terminalPanelId: readOptionalString(query.terminalPanelId),
      agent,
      status,
      after: after || null,
      limit: Math.min(limit, MAX_STATE_LIMIT),
    },
  };
}

function readOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isAgentKind(value: string): value is AppServerAgentKind {
  return value === "unknown" || normalizeAgentProviderId(value) !== null;
}

function isRunStatus(value: string): value is AppServerAgentRunStatus {
  return (
    value === "starting" ||
    value === "running" ||
    value === "idle" ||
    value === "completed" ||
    value === "failed" ||
    value === "unknown"
  );
}
import { configuration } from "@runweave/config-node";
