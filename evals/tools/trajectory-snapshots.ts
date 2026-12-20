import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import type { ActivityFactDto } from "@runweave/shared/activity";
import type { TrajectoryTree } from "@runweave/shared/trajectory";
import { redactTrajectoryText } from "../../backend/src/trajectory/redaction.ts";
import { buildActivityFactSpans, terminalSpanId, type ActivitySpanFact } from "../../backend/src/trajectory/span-mappers.ts";
import { clampTrajectorySpansToWindow } from "../../backend/src/trajectory/graph-scope.ts";
import { sha256Json } from "../core/manifest.ts";

const require = createRequire(import.meta.url);

export type TrajectoryCaptureLayer = "raw_hook" | "activity_facts" | "trajectory_tree";

export interface CuratedSnapshotEntry {
  id: string;
  snapshotRef: string;
  captureLayer: TrajectoryCaptureLayer;
  capturedAt: string;
  fileSha256: string;
  canonicalPayloadSha256: string;
  rawSourceRef?: string;
  rawSourceSha256?: string;
  linkedActivityEventIds?: Array<{
    eventId: string;
    terminalSessionId: string;
    eventName: string;
    operationId: string | null;
  }>;
  sourceEventIds?: string[];
  sourceActivityOffsets?: number[];
}

export interface CuratedTrajectoryManifest {
  schemaVersion: 1;
  suite: "trajectory-tracing";
  generatedAt: string;
  snapshots: CuratedSnapshotEntry[];
}

interface RawBehaviorFactRow {
  activity_offset: number;
  event_id: string;
  event_name: string;
  occurred_at_ms: number;
  actor_type: string;
  actor_agent: string | null;
  terminal_session_id: string | null;
  panel_id: string | null;
  thread_id: string | null;
  operation_id: string | null;
  browser_group_id: string | null;
  correlation_id: string | null;
  result_status: string | null;
  result_code: string | null;
  payload_json: string;
  producer_name: string;
  producer_version: string;
  producer_instance_id: string;
  runtime_channel: string;
  runtime_surface: string;
  cwd: string | null;
  project_id: string | null;
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function sanitizeTrajectoryString(value: string, maxLen = 400): string {
  const noHome = value
    .replace(/\/Users\/[A-Za-z0-9._-]+(?=\/|[\s"'\x60]|$)/g, "<HOME>")
    .replace(/\/home\/[A-Za-z0-9._-]+(?=\/|[\s"'\x60]|$)/g, "<HOME>");
  if (noHome.includes("\n")) {
    const lines = noHome.split(/\r?\n/).map((line) => (line.trim() ? redactTrajectoryText(line, maxLen) : ""));
    const joined = lines.join("\n");
    return joined.length > maxLen ? `${joined.slice(0, maxLen - 3)}...` : joined;
  }
  return redactTrajectoryText(noHome, maxLen);
}

export function sanitizeTrajectoryValue(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeTrajectoryString(value, 500);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((v) => sanitizeTrajectoryValue(v, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (v === undefined) continue;
      out[k] = sanitizeTrajectoryValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function openReadOnlyActivityDb(activityDbPath: string): Database.Database {
  const configuredPkg = process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR;
  const configuredBinding = process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING;
  const Driver = require(
    configuredPkg && fs.existsSync(configuredPkg)
      ? configuredPkg
      : "better-sqlite3",
  ) as typeof Database;
  return new Driver(activityDbPath, {
    readonly: true,
    fileMustExist: true,
    timeout: 5000,
    nativeBinding:
      configuredBinding && fs.existsSync(configuredBinding)
        ? configuredBinding
        : undefined,
  });
}

function rowToSanitizedFactDto(row: RawBehaviorFactRow) {
  let payload: ActivityFactDto["payload"] = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = sanitizeTrajectoryValue(parsed) as ActivityFactDto["payload"];
    }
  } catch {
    payload = {};
  }

  return {
    activityOffset: row.activity_offset,
    eventId: row.event_id,
    eventName: row.event_name as ActivityFactDto["eventName"],
    schemaVersion: 1,
    occurredAt: new Date(row.occurred_at_ms).toISOString(),
    ingestedAt: new Date(row.occurred_at_ms).toISOString(),
    producer: {
      name: row.producer_name,
      version: row.producer_version,
      instanceId: sanitizeTrajectoryString(row.producer_instance_id, 120),
    },
    actor: {
      type: row.actor_type as ActivityFactDto["actor"]["type"],
      ...(row.actor_agent ? { agent: row.actor_agent as NonNullable<ActivityFactDto["actor"]["agent"]> } : {}),
    },
    runtime: {
      channel: row.runtime_channel as ActivityFactDto["runtime"]["channel"],
      surface: row.runtime_surface as ActivityFactDto["runtime"]["surface"],
    },
    ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    scope: {
      ...(row.cwd ? { cwd: sanitizeTrajectoryString(row.cwd, 200) } : {}),
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.terminal_session_id ? { terminalSessionId: row.terminal_session_id } : {}),
      ...(row.panel_id ? { panelId: row.panel_id } : {}),
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      ...(row.operation_id ? { operationId: row.operation_id } : {}),
      ...(row.browser_group_id ? { browserGroupId: row.browser_group_id } : {}),
    },
    ...(row.result_status
      ? {
          result: {
            status: row.result_status as NonNullable<ActivityFactDto["result"]>["status"],
            ...(row.result_code ? { code: row.result_code } : {}),
          },
        }
      : {}),
    payload,
    contentDescriptors: [],
  };
}

export interface RawHookCaptureSource {
  schemaVersion: 1;
  captureLayer: "raw_hook";
  captureOrigin: "real_agy_hook_capture";
  capturedAt: string;
  conversationId?: string;
  description: string;
  transcriptRecords: Array<Record<string, unknown>>;
  hookPayloads: Array<{
    label: string;
    receivedAt?: string;
    transcriptSizeAtHook?: number | null;
    transcriptHasStepAtHook?: boolean | null;
    expectedOutcome: {
      isError?: boolean;
      exitCode?: number;
      userInputStepIndex?: number;
    };
    stdinPayload: Record<string, unknown>;
  }>;
  linkedActivityEventIds: Array<{
    eventId: string;
    terminalSessionId: string;
    eventName: string;
    operationId: string | null;
  }>;
}

const EXPECTED_TOOL_BY_LABEL: Record<string, string> = {
  agy_done_read_file: "read_file",
  agy_done_run_command_exit1: "run_command",
  agy_error_read_file: "read_file",
};

export function validateRealRawHookSource(source: RawHookCaptureSource): string[] {
  const errors: string[] = [];
  if (!source || typeof source !== "object") {
    return ["raw_hook source must be an object"];
  }
  if (source.captureOrigin !== "real_agy_hook_capture") {
    errors.push(`raw_hook source must declare captureOrigin="real_agy_hook_capture" (got "${String(source.captureOrigin ?? "")}")`);
  }
  if (!source.capturedAt || !Number.isFinite(Date.parse(source.capturedAt))) {
    errors.push("raw_hook source missing valid capturedAt ISO timestamp");
  }
  if (!Array.isArray(source.transcriptRecords) || source.transcriptRecords.length === 0) {
    errors.push("raw_hook source missing real transcriptRecords");
  }
  if (!Array.isArray(source.hookPayloads) || source.hookPayloads.length === 0) {
    errors.push("raw_hook source missing real hookPayloads");
  }
  if (errors.length > 0) return errors;

  const byStep = new Map<number, Record<string, unknown>>();
  for (const rec of source.transcriptRecords) {
    if (typeof rec.step_index === "number") {
      byStep.set(rec.step_index, rec);
    }
  }

  const seenLabels = new Set<string>();
  const seenToolIds = new Set<string>();
  for (const item of source.hookPayloads) {
    seenLabels.add(item.label);
    if (!item.receivedAt || !Number.isFinite(Date.parse(item.receivedAt))) {
      errors.push(`hookPayload "${item.label}" missing valid receivedAt ISO timestamp`);
    }
    const stdin = item.stdinPayload ?? {};
    const hookEventName = String(stdin.hookEventName ?? "");
    if (hookEventName === "PostToolUse") {
      const toolCall = stdin.toolCall as { id?: unknown; name?: unknown } | undefined;
      const toolId = typeof toolCall?.id === "string" ? toolCall.id : "";
      const toolName = typeof toolCall?.name === "string" ? toolCall.name : "";
      if (!toolId) {
        errors.push(`hookPayload "${item.label}" missing stdinPayload.toolCall.id`);
      } else {
        if (/_err$/i.test(toolId)) {
          errors.push(`hookPayload "${item.label}" has synthetic "_err" toolCall.id: ${toolId}`);
        }
        if (seenToolIds.has(toolId)) {
          errors.push(`hookPayload "${item.label}" duplicates toolCall.id: ${toolId}`);
        }
        seenToolIds.add(toolId);
      }
      const expectedTool = EXPECTED_TOOL_BY_LABEL[item.label];
      if (expectedTool && toolName !== expectedTool) {
        errors.push(`hookPayload "${item.label}" toolCall.name="${toolName}" does not match expected "${expectedTool}"`);
      }
      const stepIdx = typeof stdin.stepIdx === "number" ? stdin.stepIdx : null;
      const txRec = stepIdx !== null ? byStep.get(stepIdx) : undefined;
      if (!txRec) {
        errors.push(`hookPayload "${item.label}" stepIdx=${String(stepIdx)} not found in transcriptRecords`);
      } else {
        const status = String(txRec.status ?? "");
        const content = String(txRec.content ?? "");
        if (item.expectedOutcome.exitCode !== undefined && item.expectedOutcome.exitCode !== 0) {
          if (!content.includes(`Command exited with code ${item.expectedOutcome.exitCode}.`)) {
            errors.push(`hookPayload "${item.label}" transcript step ${stepIdx} missing exit code ${item.expectedOutcome.exitCode} evidence`);
          }
        } else if (item.expectedOutcome.isError === true) {
          if (status !== "ERROR" && status !== "FAILED" && !txRec.error) {
            errors.push(`hookPayload "${item.label}" transcript step ${stepIdx} is not an ERROR/FAILED record`);
          }
        } else if (item.expectedOutcome.isError === false) {
          if (status !== "DONE" || txRec.error) {
            errors.push(`hookPayload "${item.label}" transcript step ${stepIdx} is not a clean DONE record`);
          }
        }
      }
    } else if (hookEventName === "PreInvocation") {
      const expectedStep = item.expectedOutcome.userInputStepIndex;
      const userRec = typeof expectedStep === "number" ? byStep.get(expectedStep) : undefined;
      if (!userRec || userRec.type !== "USER_INPUT") {
        errors.push(`hookPayload "${item.label}" missing matching USER_INPUT transcript record for step_index=${String(expectedStep)}`);
      }
    }
  }

  for (const requiredLabel of [
    "agy_done_read_file",
    "agy_done_run_command_exit1",
    "agy_error_read_file",
    "agy_pre_invocation_step_index",
  ]) {
    if (!seenLabels.has(requiredLabel)) {
      errors.push(`raw_hook source missing required real hook sample "${requiredLabel}"`);
    }
  }

  return errors;
}

export function buildRawHookSnapshotPayload(source: RawHookCaptureSource): Record<string, unknown> {
  return sanitizeTrajectoryValue({
    captureOrigin: source.captureOrigin,
    capturedAt: source.capturedAt,
    description: source.description,
    transcriptRecords: source.transcriptRecords,
    hookPayloads: source.hookPayloads,
  }) as Record<string, unknown>;
}

export function buildTreeSnapshotPayloadFromFacts(
  facts: readonly ActivitySpanFact[],
): TrajectoryTree {
  const sorted = [...facts].sort(
    (a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.activityOffset - b.activityOffset,
  );
  const rootTerminalSessionId =
    sorted.find((f) => f.scope.terminalSessionId)?.scope.terminalSessionId ?? "term-harvest";
  const trajectoryId =
    sorted.find((f) => f.correlationId?.startsWith("traj_"))?.correlationId ??
    `traj_harvest_${rootTerminalSessionId}`;
  const rootStartedAt = sorted[0]?.occurredAt ?? "2026-12-07T00:00:00.000Z";
  const rootSpanId = terminalSpanId(rootTerminalSessionId);
  const parentMap = new Map<string, string>([[rootTerminalSessionId, rootSpanId]]);

  const factSpans = buildActivityFactSpans({
    trajectoryId,
    rootTerminalSessionId,
    facts: sorted,
    terminalParentSpanMap: parentMap,
  });

  const rootSpan = {
    spanId: rootSpanId,
    trajectoryId,
    kind: "root_terminal" as const,
    label: `harvested-${rootTerminalSessionId}`,
    agent: sorted.find((f) => f.actor.agent)?.actor.agent ?? "agy",
    terminalSessionId: rootTerminalSessionId,
    startedAt: rootStartedAt,
    status: "succeeded" as const,
    pointer: { authority: "activity" as const, locator: `terminal://${rootTerminalSessionId}` },
  };

  const spans = clampTrajectorySpansToWindow([rootSpan, ...factSpans], rootStartedAt);
  let updatedAt = rootStartedAt;
  for (const s of spans) {
    const end = s.endedAt ?? s.startedAt;
    if (end > updatedAt) updatedAt = end;
  }

  return {
    schemaVersion: 1,
    trajectoryId,
    rootTerminalSessionId,
    createdAt: rootStartedAt,
    updatedAt,
    spans,
    sourceStatus: {
      activity: "available",
      tasks: "available",
      reviews: "available",
      supervision: "available",
      experience: "available",
    },
  };
}

export function curateTrajectorySnapshots(params: {
  repoRoot: string;
  activityDbPath?: string;
  rawHookSourcePath?: string;
}): { manifestPath: string; manifest: CuratedTrajectoryManifest } {
  const activityDbPath =
    params.activityDbPath ?? path.join(os.homedir(), ".runweave", "activity", "activity.sqlite");
  if (!fs.existsSync(activityDbPath)) {
    throw new Error(`Activity DB not found for trajectory curation: ${activityDbPath}`);
  }

  const suiteDir = path.join(params.repoRoot, "evals", "suites", "trajectory-tracing");
  const snapshotsDir = path.join(suiteDir, "snapshots");
  const rawSourcesDir = path.join(snapshotsDir, "raw-sources");
  const rawSourceRel = "snapshots/raw-sources/agy-raw-hook-capture.source.json";
  const rawSourceDestAbs = path.join(suiteDir, rawSourceRel);
  const rawSourceInputAbs = params.rawHookSourcePath
    ? path.resolve(params.rawHookSourcePath)
    : rawSourceDestAbs;

  if (!fs.existsSync(rawSourceInputAbs)) {
    throw new Error(
      `Missing real raw_hook capture source at ${rawSourceInputAbs}. Provide --raw-hook-source <path> captured from real AGY hooks & transcript.jsonl; refusing to fabricate synthetic Hook/transcript records.`,
    );
  }

  const rawSource = JSON.parse(fs.readFileSync(rawSourceInputAbs, "utf8")) as RawHookCaptureSource;
  const rawValidationErrors = validateRealRawHookSource(rawSource);
  if (rawValidationErrors.length > 0) {
    throw new Error(
      `Invalid real raw_hook capture source (${rawSourceInputAbs}): ${rawValidationErrors.join("; ")}`,
    );
  }

  fs.mkdirSync(rawSourcesDir, { recursive: true });

  const db = openReadOnlyActivityDb(activityDbPath);
  try {
    const capturedAt = new Date().toISOString();

    // 1. raw_hook layer: strictly freeze from the provided real AGY capture source (never synthesize).
    // If linkedActivityEventIds are declared, verify they exist in activity.sqlite.
    if (Array.isArray(rawSource.linkedActivityEventIds) && rawSource.linkedActivityEventIds.length > 0) {
      const checkStmt = db.prepare(
        "SELECT terminal_session_id, event_name, operation_id FROM behavior_facts WHERE event_id = ?",
      );
      for (const link of rawSource.linkedActivityEventIds) {
        const row = checkStmt.get(link.eventId) as
          | { terminal_session_id: string | null; event_name: string; operation_id: string | null }
          | undefined;
        if (!row) {
          throw new Error(`raw_hook source linked event_id not found in ${activityDbPath}: ${link.eventId}`);
        }
      }
    }

    const rawSourceText = fs.readFileSync(rawSourceInputAbs, "utf8");
    if (path.resolve(rawSourceInputAbs) !== path.resolve(rawSourceDestAbs)) {
      fs.writeFileSync(rawSourceDestAbs, rawSourceText, "utf8");
    }

    const rawHookPayload = buildRawHookSnapshotPayload(rawSource);
    const rawHookSnapRel = "snapshots/agy-raw-hook-capture.json";
    const rawHookSnapAbs = path.join(suiteDir, rawHookSnapRel);
    const rawHookSnapDoc = {
      schemaVersion: 1,
      captureLayer: "raw_hook",
      capturedAt: rawSource.capturedAt,
      rawSourceRef: rawSourceRel,
      payload: rawHookPayload,
    };
    const rawHookSnapText = `${JSON.stringify(rawHookSnapDoc, null, 2)}\n`;
    fs.writeFileSync(rawHookSnapAbs, rawHookSnapText, "utf8");

    // 2. activity_facts layer: extract real agy + codex rows from activity.sqlite
    const sampleAgyRows = db
      .prepare(
        `SELECT activity_offset, event_id, event_name, occurred_at_ms, actor_type, actor_agent,
                terminal_session_id, panel_id, thread_id, operation_id, browser_group_id,
                correlation_id, result_status, result_code, payload_json,
                producer_name, producer_version, producer_instance_id,
                runtime_channel, runtime_surface, cwd, project_id
         FROM behavior_facts
         WHERE actor_agent = 'agy' AND terminal_session_id IS NOT NULL
         ORDER BY activity_offset DESC
         LIMIT 20`,
      )
      .all() as RawBehaviorFactRow[];
    const sampleCodexRows = db
      .prepare(
        `SELECT activity_offset, event_id, event_name, occurred_at_ms, actor_type, actor_agent,
                terminal_session_id, panel_id, thread_id, operation_id, browser_group_id,
                correlation_id, result_status, result_code, payload_json,
                producer_name, producer_version, producer_instance_id,
                runtime_channel, runtime_surface, cwd, project_id
         FROM behavior_facts
         WHERE actor_agent = 'codex' AND terminal_session_id IS NOT NULL
         ORDER BY activity_offset DESC
         LIMIT 20`,
      )
      .all() as RawBehaviorFactRow[];

    const combinedFactRows = [...sampleAgyRows, ...sampleCodexRows].sort(
      (a, b) => a.activity_offset - b.activity_offset,
    );
    if (sampleAgyRows.length === 0 || sampleCodexRows.length === 0) {
      throw new Error(
        `activity_facts curation requires both real agy and codex rows in ${activityDbPath} (got agy=${sampleAgyRows.length}, codex=${sampleCodexRows.length})`,
      );
    }
    const sanitizedFacts = combinedFactRows.map(rowToSanitizedFactDto);
    const factsSnapRel = "snapshots/activity-facts-agy-codex.json";
    const factsSnapAbs = path.join(suiteDir, factsSnapRel);
    const factsSnapDoc = {
      schemaVersion: 1,
      captureLayer: "activity_facts",
      capturedAt,
      payload: { facts: sanitizedFacts },
    };
    const factsSnapText = `${JSON.stringify(factsSnapDoc, null, 2)}\n`;
    fs.writeFileSync(factsSnapAbs, factsSnapText, "utf8");

    // 3. trajectory_tree layer: pick a real heavy session from activity.sqlite and build a sanitized TrajectoryTree
    const heavySession = db
      .prepare(
        `SELECT terminal_session_id, COUNT(*) AS cnt
         FROM behavior_facts
         WHERE terminal_session_id IS NOT NULL AND actor_agent IN ('agy', 'codex')
         GROUP BY terminal_session_id
         ORDER BY cnt DESC
         LIMIT 1`,
      )
      .get() as { terminal_session_id: string; cnt: number } | undefined;

    if (!heavySession) {
      throw new Error("No heavy agy/codex terminal session found in activity.sqlite.");
    }

    const heavyRows = db
      .prepare(
        `SELECT activity_offset, event_id, event_name, occurred_at_ms, actor_type, actor_agent,
                terminal_session_id, panel_id, thread_id, operation_id, browser_group_id,
                correlation_id, result_status, result_code, payload_json,
                producer_name, producer_version, producer_instance_id,
                runtime_channel, runtime_surface, cwd, project_id
         FROM behavior_facts
         WHERE terminal_session_id = ?
         ORDER BY activity_offset DESC
         LIMIT 80`,
      )
      .all(heavySession.terminal_session_id) as RawBehaviorFactRow[];
    heavyRows.sort((a, b) => a.activity_offset - b.activity_offset);
    const heavyFacts = heavyRows.map(rowToSanitizedFactDto);
    const heavyTree = buildTreeSnapshotPayloadFromFacts(heavyFacts);

    const treeSnapRel = "snapshots/trajectory-tree-heavy-real.json";
    const treeSnapAbs = path.join(suiteDir, treeSnapRel);
    const treeSnapDoc = {
      schemaVersion: 1,
      captureLayer: "trajectory_tree",
      capturedAt,
      payload: heavyTree,
    };
    const treeSnapText = `${JSON.stringify(treeSnapDoc, null, 2)}\n`;
    fs.writeFileSync(treeSnapAbs, treeSnapText, "utf8");

    const manifest: CuratedTrajectoryManifest = {
      schemaVersion: 1,
      suite: "trajectory-tracing",
      generatedAt: capturedAt,
      snapshots: [
        {
          id: "agy-raw-hook-capture",
          snapshotRef: rawHookSnapRel,
          captureLayer: "raw_hook",
          capturedAt,
          rawSourceRef: rawSourceRel,
          rawSourceSha256: sha256Text(rawSourceText),
          linkedActivityEventIds: rawSource.linkedActivityEventIds,
          canonicalPayloadSha256: sha256Json(rawHookPayload),
          fileSha256: sha256Text(rawHookSnapText),
        },
        {
          id: "activity-facts-agy-codex",
          snapshotRef: factsSnapRel,
          captureLayer: "activity_facts",
          capturedAt,
          sourceEventIds: combinedFactRows.map((r) => r.event_id),
          sourceActivityOffsets: combinedFactRows.map((r) => r.activity_offset),
          canonicalPayloadSha256: sha256Json(factsSnapDoc.payload),
          fileSha256: sha256Text(factsSnapText),
        },
        {
          id: "trajectory-tree-heavy-real",
          snapshotRef: treeSnapRel,
          captureLayer: "trajectory_tree",
          capturedAt,
          sourceEventIds: heavyRows.map((r) => r.event_id),
          sourceActivityOffsets: heavyRows.map((r) => r.activity_offset),
          canonicalPayloadSha256: sha256Json(treeSnapDoc.payload),
          fileSha256: sha256Text(treeSnapText),
        },
      ],
    };

    const manifestPath = path.join(snapshotsDir, "curated-manifest.json");
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return { manifestPath, manifest };
  } finally {
    db.close();
  }
}

export function verifyTrajectorySnapshots(params: {
  repoRoot: string;
  activityDbPath?: string;
}): { ok: boolean; checked: number; errors: string[] } {
  const suiteDir = path.join(params.repoRoot, "evals", "suites", "trajectory-tracing");
  const manifestPath = path.join(suiteDir, "snapshots", "curated-manifest.json");
  const errors: string[] = [];

  if (!fs.existsSync(manifestPath)) {
    return { ok: false, checked: 0, errors: [`Missing manifest: ${manifestPath}`] };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as CuratedTrajectoryManifest;
  const db =
    params.activityDbPath && fs.existsSync(params.activityDbPath)
      ? openReadOnlyActivityDb(params.activityDbPath)
      : null;

  try {
    for (const entry of manifest.snapshots ?? []) {
      const snapAbs = path.join(suiteDir, entry.snapshotRef);
      if (!fs.existsSync(snapAbs)) {
        errors.push(`Missing snapshot file: ${entry.snapshotRef}`);
        continue;
      }
      const rawText = fs.readFileSync(snapAbs, "utf8");
      if (sha256Text(rawText) !== entry.fileSha256) {
        errors.push(`fileSha256 mismatch for ${entry.snapshotRef}`);
      }
      const parsed = JSON.parse(rawText) as { payload: unknown };
      if (sha256Json(parsed.payload) !== entry.canonicalPayloadSha256) {
        errors.push(`canonicalPayloadSha256 mismatch for ${entry.snapshotRef}`);
      }

      if (entry.captureLayer === "raw_hook") {
        if (!entry.rawSourceRef) {
          errors.push(`raw_hook ${entry.id} missing rawSourceRef`);
          continue;
        }
        const rawSrcAbs = path.join(suiteDir, entry.rawSourceRef);
        if (!fs.existsSync(rawSrcAbs)) {
          errors.push(`Missing rawSourceRef: ${entry.rawSourceRef}`);
          continue;
        }
        const rawSrcText = fs.readFileSync(rawSrcAbs, "utf8");
        if (sha256Text(rawSrcText) !== entry.rawSourceSha256) {
          errors.push(`rawSourceSha256 mismatch for ${entry.rawSourceRef}`);
        }
        const rawSource = JSON.parse(rawSrcText) as RawHookCaptureSource;
        const sourceErrors = validateRealRawHookSource(rawSource);
        for (const err of sourceErrors) {
          errors.push(`raw_hook ${entry.id}: ${err}`);
        }
        const rebuiltPayload = buildRawHookSnapshotPayload(rawSource);
        if (sha256Json(rebuiltPayload) !== entry.canonicalPayloadSha256) {
          errors.push(`Rebuilt raw_hook payload digest mismatch for ${entry.id}`);
        }
        if (db && entry.linkedActivityEventIds?.length) {
          const stmt = db.prepare(
            "SELECT terminal_session_id, event_name, operation_id FROM behavior_facts WHERE event_id = ?",
          );
          for (const link of entry.linkedActivityEventIds) {
            const row = stmt.get(link.eventId) as
              | { terminal_session_id: string | null; event_name: string; operation_id: string | null }
              | undefined;
            if (!row) {
              errors.push(`raw_hook ${entry.id} linked event_id not found in DB: ${link.eventId}`);
            } else if (
              row.terminal_session_id !== link.terminalSessionId ||
              row.event_name !== link.eventName ||
              row.operation_id !== link.operationId
            ) {
              errors.push(`raw_hook ${entry.id} linked event ${link.eventId} metadata mismatch in DB`);
            }
          }
        }
      } else if (db && entry.sourceEventIds?.length) {
        const placeholders = entry.sourceEventIds.map(() => "?").join(", ");
        const rows = db
          .prepare(
            `SELECT activity_offset, event_id, event_name, occurred_at_ms, actor_type, actor_agent,
                    terminal_session_id, panel_id, thread_id, operation_id, browser_group_id,
                    correlation_id, result_status, result_code, payload_json,
                    producer_name, producer_version, producer_instance_id,
                    runtime_channel, runtime_surface, cwd, project_id
             FROM behavior_facts
             WHERE event_id IN (${placeholders})
             ORDER BY activity_offset ASC`,
          )
          .all(...entry.sourceEventIds) as RawBehaviorFactRow[];
        if (rows.length !== entry.sourceEventIds.length) {
          errors.push(
            `${entry.id}: expected ${entry.sourceEventIds.length} sourceEventIds in DB, found ${rows.length}`,
          );
        } else {
          const rebuiltFacts = rows.map(rowToSanitizedFactDto);
          const rebuiltPayload =
            entry.captureLayer === "activity_facts"
              ? { facts: rebuiltFacts }
              : buildTreeSnapshotPayloadFromFacts(rebuiltFacts);
          if (sha256Json(rebuiltPayload) !== entry.canonicalPayloadSha256) {
            errors.push(`${entry.id}: deterministic re-extraction from activity.sqlite digest mismatch`);
          }
        }
      }
    }
  } finally {
    db?.close();
  }

  return { ok: errors.length === 0, checked: manifest.snapshots?.length ?? 0, errors };
}
