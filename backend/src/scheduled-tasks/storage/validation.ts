import { recoverySchema } from "../providers/result";
import { z } from "zod";
import type {
  ScheduledRun,
  ScheduledTask,
} from "@runweave/shared/scheduled-tasks";
import { validateSchedule } from "../schedule";

const text = z.string().min(1);
const timestamp = z.string().datetime();
const provider = z.enum(["codex", "trae", "pi", "agy"]);
const schedule = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("daily"), timezone: text, localTime: text }),
    z.object({ kind: z.literal("weekdays"), timezone: text, localTime: text }),
    z.object({
      kind: z.literal("weekly"),
      timezone: text,
      localTime: text,
      weekdays: z.array(z.number().int()),
    }),
    z.object({ kind: z.literal("once"), timezone: text, runAt: timestamp }),
    z
      .object({
        kind: z.literal("interval"),
        timezone: text,
        everyMinutes: z.number().int().min(15).max(1440),
      })
      .strict(),
  ])
  .superRefine((value, ctx) => {
    try {
      validateSchedule(value);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Invalid schedule",
      });
    }
  });
const config = z.object({
  name: text,
  provider,
  prompt: text,
  model: text.optional(),
  effort: text.optional(),
  continuationPolicy: z.object({ mode: z.enum(["off", "bounded"]) }).optional(),
  fallback: z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("disabled") }),
      z.object({
        mode: z.literal("custom"),
        provider,
        model: text.optional(),
        effort: text.optional(),
      }),
    ])
    .optional(),
  executionPolicy: z
    .string()
    .optional()
    .transform(() => "full-access" as const),
  schedule,
  misfirePolicy: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("skip") }),
    z.object({
      mode: z.literal("catch-up-latest"),
      maxDelaySeconds: z.number().int().positive().max(604800),
    }),
  ]),
  origin: z
    .discriminatedUnion("kind", [
      z.object({
        kind: z.literal("quick-input"),
        quickInputId: text,
        projectId: text,
        projectName: text,
        worktreeName: text.nullable(),
        backgroundRuntime: z.enum(["headless", "terminal"]).optional(),
      }),
      z.object({
        kind: z.literal("runtime-status-triage"),
        incidentId: text,
        itemId: text,
        sourceId: text,
        capabilityId: z.enum([
          "node",
          "terminal",
          "feishu",
          "app-server",
          "workspace-services",
          "desktop",
          "background-tasks",
          "research-mcp",
          "agent-toolchain",
        ]),
        attention: z.enum(["warning", "error"]),
        mode: z
          .string()
          .optional()
          .transform(() => "safe-remediate" as const),
      }),
    ])
    .optional(),
});
const taskSchema: z.ZodType<ScheduledTask, z.ZodTypeDef, unknown> = config.extend({
  id: text,
  revision: z.number().int().positive(),
  enabled: z.boolean(),
  nextRunAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: timestamp.nullable(),
});
const runSchema: z.ZodType<ScheduledRun, z.ZodTypeDef, unknown> = z.object({
  revision: z.number().int().positive().optional(),
  resultRevision: z.number().int().nonnegative().optional(),
  activeAttemptId: text.nullable().optional(),
  continuationInput: z.string().trim().min(1).max(8000).optional(),
  executionBudget: z
    .object({
      timeoutMs: z.number().positive(),
      maxOutputBytes: z.number().int().positive(),
    })
    .optional(),
  continuation: z
    .object({
      count: z.number().int().min(0).max(3),
      maxAttempts: z.literal(3),
      delaysMs: z.tuple([
        z.literal(60000),
        z.literal(300000),
        z.literal(900000),
      ]),
      windowMs: z.literal(3600000),
      activeMs: z.number().nonnegative(),
      deadline: timestamp.nullable(),
      nextAt: timestamp.nullable(),
      recovery: recoverySchema.nullable(),
      stopReason: z.string().nullable(),
    })
    .optional(),
  id: text,
  taskId: text,
  taskRevision: z.number().int().positive(),
  snapshot: config,
  trigger: z.enum(["scheduled", "manual"]),
  scheduledFor: timestamp,
  dispatch: z
    .object({
      evaluatedAt: timestamp,
      latenessMs: z.number().finite().nonnegative(),
      catchUp: z.boolean(),
      coalescedFrom: timestamp.optional(),
    })
    .nullable(),
  status: z.enum([
    "queued",
    "running",
    "stopping",
    "waiting",
    "completed",
    "failed",
    "cancelled",
    "skipped",
  ]),
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  archivedAt: timestamp.optional(),
  summary: z.string().nullable(),
  outcome: z.enum(["succeeded", "blocked", "failed"]).optional(),
  fallbackExecution: z
    .object({
      fromProvider: provider,
      fromModel: text.optional(),
      toProvider: provider,
      toModel: text.optional(),
      toEffort: text.optional(),
      triggerCode: text,
      triggerReason: z.string(),
      switchedAt: timestamp,
    })
    .nullable()
    .optional(),
  error: z.object({ code: text, message: z.string() }).nullable(),
  artifacts: z.array(
    z.object({
      label: z.string(),
      kind: z.enum(["link", "file", "text"]),
      url: z.string().optional(),
      text: z.string().optional(),
      fileRef: z.string().optional(),
    }),
  ),
  outputCursor: z.string().nullable(),
  executionContext: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("task-workspace"), cwd: text }).strict(),
    z.object({ kind: z.literal("project"), cwd: text, projectId: text }).strict(),
    z.object({ kind: z.literal("unavailable"), cwd: z.null(), reason: z.literal("legacy-context-unavailable"), originalProjectId: text.nullable() }).strict(),
  ]),
  threadRef: z
    .object({ provider, threadId: text, sessionFile: z.string().optional() })
    .nullable(),
  recoverable: z.boolean(),
  executionLease: z
    .object({
      kind: z.literal("quick-input-terminal"),
      survivesRestart: z.boolean(),
      terminalSessionId: text,
      panelId: text,
      operationId: text,
      initialTurnCount: z.number().int().nonnegative(),
      deadlineAt: z.number().finite(),
    })
    .nullable()
    .optional(),
  terminalBinding: z
    .object({
      terminalSessionId: text,
      panelId: text,
      attachmentState: z.enum(["creating", "starting", "ready", "failed"]),
      error: z.string().optional(),
    })
    .nullable(),
});

export interface StoredRow {
  id: string;
  payload_json: string;
  [key: string]: unknown;
}

export class InvalidScheduledRecord extends Error {
  constructor(
    readonly kind: "task" | "run",
    readonly recordId: string,
    readonly field: string,
  ) {
    super(`scheduled_record_invalid:${kind}:${recordId}:${field}`);
  }
}

function parse<T>(
  row: StoredRow,
  kind: "task" | "run",
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  columns: Record<string, string>,
): T {
  let value: unknown;
  try {
    value = JSON.parse(row.payload_json);
  } catch {
    throw new InvalidScheduledRecord(kind, row.id, "payload_json");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new InvalidScheduledRecord(
      kind,
      row.id,
      result.error.issues[0]?.path.join(".") || "payload_json",
    );
  }
  const fields = result.data as Record<string, unknown>;
  for (const [column, field] of Object.entries(columns)) {
    const expected =
      field === "enabled" ? Number(fields[field]) : fields[field];
    if (row[column] !== expected)
      throw new InvalidScheduledRecord(kind, row.id, field);
  }
  // Validate without rewriting or discarding stored extension fields,
  // normalizing legacy executionPolicy and triage mode values in place.
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const target =
      kind === "run" && record.snapshot && typeof record.snapshot === "object"
        ? (record.snapshot as Record<string, unknown>)
        : record;
    if (target.executionPolicy !== undefined) {
      target.executionPolicy = "full-access";
    }
    if (
      target.origin &&
      typeof target.origin === "object" &&
      (target.origin as Record<string, unknown>).kind === "runtime-status-triage"
    ) {
      (target.origin as Record<string, unknown>).mode = "safe-remediate";
    }
  }
  return value as T;
}

export function parseTask(row: StoredRow): ScheduledTask {
  return parse(row, "task", taskSchema, {
    id: "id",
    revision: "revision",
    name: "name",
    enabled: "enabled",
    next_run_at: "nextRunAt",
    deleted_at: "deletedAt",
  });
}
export function parseRun(row: StoredRow): ScheduledRun {
  return parse(row, "run", runSchema, {
    id: "id",
    task_id: "taskId",
    status: "status",
    trigger_kind: "trigger",
    scheduled_for: "scheduledFor",
  });
}
