#!/usr/bin/env -S pnpm --dir backend exec tsx
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import type { TrajectoryDigest, TrajectoryTree } from "@runweave/shared/trajectory";
import * as browserAttrNs from "../../backend/src/trajectory/browser-attribution.ts";
import * as harnessNs from "../core/live-harness.ts";
import * as typesNs from "../core/types.ts";
import type { LiveBackendClient } from "../core/live-harness.ts";

function unwrapNs<T extends object>(mod: T): T {
  const rec = mod as Record<string, unknown>;
  if (rec.default && typeof rec.default === "object" && Object.keys(rec).every((k) => k === "default" || k === "module.exports")) {
    return rec.default as T;
  }
  return mod;
}

const { deriveTerminalBrowserGroupId } = unwrapNs(browserAttrNs);
const { resolveTargetBackend } = unwrapNs(harnessNs);
const { EVAL_EXIT_CODES } = unwrapNs(typesNs);

const require = createRequire(import.meta.url);

export interface RealityAuditOptions {
  target?: string;
  backendUrl?: string;
  activityDbPath?: string;
  from?: string;
  to?: string;
  sessionIds?: string[];
  requireProviders?: string[];
  dbOnly?: boolean;
  json?: boolean;
}

export interface RealityInvariantResult {
  id: string;
  passed: boolean;
  detail: string;
  metrics?: Record<string, number | string | boolean | null>;
}

export interface RealityAuditReport {
  schemaVersion: 1;
  auditedAt: string;
  passed: boolean;
  failureCode?: string;
  instance: {
    backendBaseUrl: string | null;
    serviceInstanceId: string | null;
    environmentKind: string | null;
    environmentInstanceId: string | null;
    sourceRevision: string;
    activityDbPath: string;
    sameInstanceVerified: boolean;
  };
  window: {
    from: string | null;
    to: string | null;
    sessionIds: string[];
    totalFacts: number;
    observedProviders: string[];
  };
  metrics: {
    agyToolUniqueCount: number;
    agyToolUnresolvedCount: number;
    agyToolUnresolvedRatio: number;
    agyToolRawRowCount: number;
    agyToolRawNullRowCount: number;
    agyToolCaptureLagRatio: number;
    agySubmitCount: number;
    agyResponseCount: number;
    agySubmitToResponseRatio: number | null;
    codexLifecycleTotal: number;
    codexLifecycleNonTrajCount: number;
    actorOtherCount: number;
    terminalBrowserEventCount: number;
    terminalBrowserUnattributedCount: number;
    terminalBrowserUnattributedRatio: number;
    sampledTreeCount: number;
    digestExperienceViolationCount: number;
    temporalOrderingViolationCount: number;
  };
  invariants: RealityInvariantResult[];
}

interface HealthResponse {
  status?: string;
  serviceInstanceId?: string;
  sourceRevision?: string;
  environment?: {
    kind?: string;
    instanceId?: string;
    configRoot?: string;
    stateRoot?: string;
  };
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function parseFlagMap(argv: string[]): Map<string, string | boolean> {
  const flags = new Map<string, string | boolean>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--" || !token.startsWith("--")) continue;
    const eqIdx = token.indexOf("=");
    if (eqIdx > 2) {
      flags.set(token.slice(2, eqIdx), token.slice(eqIdx + 1));
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return flags;
}

function resolveDefaultActivityDbPath(health: HealthResponse | null): string {
  const configRoot = health?.environment?.configRoot?.trim();
  if (configRoot) {
    const candidates = [
      path.join(configRoot, "data", "activity", "activity.sqlite"),
      path.join(configRoot, "activity", "activity.sqlite"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const stateRoot = health?.environment?.stateRoot?.trim();
  if (stateRoot) {
    const candidates = [
      path.join(stateRoot, "data", "activity", "activity.sqlite"),
      path.join(stateRoot, "activity", "activity.sqlite"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const envHome = process.env.RUNWEAVE_ACTIVITY_HOME?.trim();
  if (envHome) {
    const candidate = path.join(envHome, "activity.sqlite");
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(os.homedir(), ".runweave", "activity", "activity.sqlite");
}

async function fetchBackendHealth(baseUrl: string): Promise<HealthResponse | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/health`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    return (await res.json()) as HealthResponse;
  } catch {
    return null;
  }
}

export async function runTrajectoryRealityAudit(
  options: RealityAuditOptions,
): Promise<RealityAuditReport> {
  const auditedAt = new Date().toISOString();
  const targetArg = options.backendUrl ?? options.target ?? (options.dbOnly ? undefined : "stable");

  let client: LiveBackendClient | null = null;
  let health: HealthResponse | null = null;
  if (targetArg && !options.dbOnly) {
    client = await resolveTargetBackend(targetArg);
    health = await fetchBackendHealth(client.baseUrl);
  }

  const activityDbPath = options.activityDbPath
    ? path.resolve(options.activityDbPath)
    : resolveDefaultActivityDbPath(health);

  if (!fs.existsSync(activityDbPath)) {
    return {
      schemaVersion: 1,
      auditedAt,
      passed: false,
      failureCode: "ACTIVITY_DB_NOT_FOUND",
      instance: {
        backendBaseUrl: client?.baseUrl ?? null,
        serviceInstanceId: health?.serviceInstanceId ?? null,
        environmentKind: health?.environment?.kind ?? null,
        environmentInstanceId: health?.environment?.instanceId ?? null,
        sourceRevision: health?.sourceRevision ?? "unavailable",
        activityDbPath,
        sameInstanceVerified: false,
      },
      window: {
        from: options.from ?? null,
        to: options.to ?? null,
        sessionIds: options.sessionIds ?? [],
        totalFacts: 0,
        observedProviders: [],
      },
      metrics: {
        agyToolUniqueCount: 0,
        agyToolUnresolvedCount: 0,
        agyToolUnresolvedRatio: 0,
        agyToolRawRowCount: 0,
        agyToolRawNullRowCount: 0,
        agyToolCaptureLagRatio: 0,
        agySubmitCount: 0,
        agyResponseCount: 0,
        agySubmitToResponseRatio: null,
        codexLifecycleTotal: 0,
        codexLifecycleNonTrajCount: 0,
        actorOtherCount: 0,
        terminalBrowserEventCount: 0,
        terminalBrowserUnattributedCount: 0,
        terminalBrowserUnattributedRatio: 0,
        sampledTreeCount: 0,
        digestExperienceViolationCount: 0,
        temporalOrderingViolationCount: 0,
      },
      invariants: [
        {
          id: "activity_db_available",
          passed: false,
          detail: `Activity database not found at ${activityDbPath}`,
        },
      ],
    };
  }

  const configuredPkg = process.env.RUNWEAVE_BETTER_SQLITE3_PACKAGE_DIR;
  const configuredBinding = process.env.RUNWEAVE_BETTER_SQLITE3_NATIVE_BINDING;
  const Driver = require(
    configuredPkg && fs.existsSync(configuredPkg)
      ? configuredPkg
      : "better-sqlite3",
  ) as typeof Database;
  const db = new Driver(activityDbPath, {
    readonly: true,
    fileMustExist: true,
    timeout: 5000,
    nativeBinding:
      configuredBinding && fs.existsSync(configuredBinding)
        ? configuredBinding
        : undefined,
  });

  try {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options.from) {
      const fromMs = Date.parse(options.from);
      if (!Number.isFinite(fromMs)) throw new Error(`Invalid --from timestamp: ${options.from}`);
      clauses.push("occurred_at_ms >= ?");
      params.push(fromMs);
    }
    if (options.to) {
      const toMs = Date.parse(options.to);
      if (!Number.isFinite(toMs)) throw new Error(`Invalid --to timestamp: ${options.to}`);
      clauses.push("occurred_at_ms <= ?");
      params.push(toMs);
    }
    if (options.sessionIds && options.sessionIds.length > 0) {
      clauses.push(`terminal_session_id IN (${options.sessionIds.map(() => "?").join(", ")})`);
      params.push(...options.sessionIds);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM behavior_facts ${whereSql}`)
      .get(...params) as { cnt: number };
    const totalFacts = countRow?.cnt ?? 0;

    const hasValidHealthIdentity = Boolean(
      health &&
      typeof health.serviceInstanceId === "string" &&
      health.serviceInstanceId.trim().length > 0 &&
      typeof health.environment?.kind === "string" &&
      health.environment.kind.trim().length > 0,
    );

    if (totalFacts === 0) {
      return {
        schemaVersion: 1,
        auditedAt,
        passed: false,
        failureCode: "NO_DATA_IN_WINDOW",
        instance: {
          backendBaseUrl: client?.baseUrl ?? null,
          serviceInstanceId: health?.serviceInstanceId ?? null,
          environmentKind: health?.environment?.kind ?? null,
          environmentInstanceId: health?.environment?.instanceId ?? null,
          sourceRevision: health?.sourceRevision ?? "unavailable",
          activityDbPath,
          sameInstanceVerified: Boolean(client && hasValidHealthIdentity),
        },
        window: {
          from: options.from ?? null,
          to: options.to ?? null,
          sessionIds: options.sessionIds ?? [],
          totalFacts: 0,
          observedProviders: [],
        },
        metrics: {
          agyToolUniqueCount: 0,
          agyToolUnresolvedCount: 0,
          agyToolUnresolvedRatio: 0,
          agyToolRawRowCount: 0,
          agyToolRawNullRowCount: 0,
          agyToolCaptureLagRatio: 0,
          agySubmitCount: 0,
          agyResponseCount: 0,
          agySubmitToResponseRatio: null,
          codexLifecycleTotal: 0,
          codexLifecycleNonTrajCount: 0,
          actorOtherCount: 0,
          terminalBrowserEventCount: 0,
          terminalBrowserUnattributedCount: 0,
          terminalBrowserUnattributedRatio: 0,
          sampledTreeCount: 0,
          digestExperienceViolationCount: 0,
          temporalOrderingViolationCount: 0,
        },
        invariants: [
          {
            id: "non_empty_window",
            passed: false,
            detail: "NO_DATA_IN_WINDOW: 0 behavior_facts matched the requested filter.",
          },
        ],
      };
    }

    // Cross-verify DB vs Backend API belongs to the SAME instance!
    let sameInstanceVerified = !client;
    let instanceMismatchDetail: string | null = null;
    if (client) {
      if (!hasValidHealthIdentity) {
        sameInstanceVerified = false;
        instanceMismatchDetail = `GET ${client.baseUrl}/health missing required identity fields (serviceInstanceId and environment.kind)`;
      } else {
        const probeRow = db
          .prepare(
            `SELECT event_id FROM behavior_facts ${whereSql} ORDER BY activity_offset DESC LIMIT 1`,
          )
          .get(...params) as { event_id: string } | undefined;
        if (probeRow) {
          try {
            const apiRes = await client.requestJson<{ facts?: Array<{ eventId: string }> }>(
              `/api/activity/facts?eventId=${encodeURIComponent(probeRow.event_id)}&limit=1`,
            );
            const matched = Boolean(apiRes.facts?.some((f) => f.eventId === probeRow.event_id));
            sameInstanceVerified = matched;
            if (!matched) {
              instanceMismatchDetail = `DB event ${probeRow.event_id} in ${activityDbPath} was NOT found via ${client.baseUrl}/api/activity/facts (possible Stable vs Dev Session mismatch)`;
            }
          } catch (err) {
            sameInstanceVerified = false;
            instanceMismatchDetail = `Failed to cross-verify event ${probeRow.event_id} against ${client.baseUrl}: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      }
    }

    // Observed providers in window
    const providerRows = db
      .prepare(
        `SELECT DISTINCT actor_agent FROM behavior_facts ${whereSql ? `${whereSql} AND` : "WHERE"} actor_agent IS NOT NULL`,
      )
      .all(...params) as Array<{ actor_agent: string }>;
    const observedProviders = providerRows.map((r) => r.actor_agent).sort();

    // Invariant 1: No actor_agent='other' on agent/prompt events
    const actorOtherRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM behavior_facts ${whereSql ? `${whereSql} AND` : "WHERE"} actor_agent = 'other' AND (event_name LIKE 'agent.%' OR event_name = 'user.query.submit_requested')`,
      )
      .get(...params) as { cnt: number };
    const actorOtherCount = actorOtherRow?.cnt ?? 0;

    // Invariant 2: AGY tool unresolved ratio (<5%) grouped by (terminal_session_id, COALESCE(operation_id, event_id))
    // Separate raw NULL row ratio as captureLagRatio
    const agyToolRaw = db
      .prepare(
        `SELECT COUNT(*) AS totalRows,
                SUM(CASE WHEN result_status IS NULL THEN 1 ELSE 0 END) AS nullRows
         FROM behavior_facts
         ${whereSql ? `${whereSql} AND` : "WHERE"} actor_agent = 'agy' AND event_name = 'agent.tool.completed'`,
      )
      .get(...params) as { totalRows: number; nullRows: number | null };
    const agyToolRawRowCount = agyToolRaw?.totalRows ?? 0;
    const agyToolRawNullRowCount = agyToolRaw?.nullRows ?? 0;
    const agyToolCaptureLagRatio =
      agyToolRawRowCount > 0 ? round4(agyToolRawNullRowCount / agyToolRawRowCount) : 0;

    const agyToolGrouped = db
      .prepare(
        `SELECT COUNT(*) AS uniqueCalls,
                SUM(CASE WHEN resolved = 0 THEN 1 ELSE 0 END) AS unresolvedCalls
         FROM (
           SELECT COALESCE(terminal_session_id, ''), COALESCE(operation_id, event_id),
                  MAX(CASE WHEN result_status IN ('succeeded', 'failed', 'cancelled') THEN 1 ELSE 0 END) AS resolved
           FROM behavior_facts
           ${whereSql ? `${whereSql} AND` : "WHERE"} actor_agent = 'agy' AND event_name = 'agent.tool.completed'
           GROUP BY COALESCE(terminal_session_id, ''), COALESCE(operation_id, event_id)
         )`,
      )
      .get(...params) as { uniqueCalls: number; unresolvedCalls: number | null };
    const agyToolUniqueCount = agyToolGrouped?.uniqueCalls ?? 0;
    const agyToolUnresolvedCount = agyToolGrouped?.unresolvedCalls ?? 0;
    const agyToolUnresolvedRatio =
      agyToolUniqueCount > 0 ? round4(agyToolUnresolvedCount / agyToolUniqueCount) : 0;

    // Invariant 3: AGY prompt inflation bounded
    const agyTurns = db
      .prepare(
        `SELECT SUM(CASE WHEN event_name = 'user.query.submit_requested' THEN 1 ELSE 0 END) AS submits,
                SUM(CASE WHEN event_name = 'agent.response.observed' THEN 1 ELSE 0 END) AS responses
         FROM behavior_facts
         ${whereSql ? `${whereSql} AND` : "WHERE"} actor_agent = 'agy'`,
      )
      .get(...params) as { submits: number | null; responses: number | null };
    const agySubmitCount = agyTurns?.submits ?? 0;
    const agyResponseCount = agyTurns?.responses ?? 0;
    const agySubmitToResponseRatio =
      agyResponseCount > 0 ? round4(agySubmitCount / agyResponseCount) : null;
    const agyPromptBounded =
      agyResponseCount > 0
        ? agySubmitToResponseRatio! <= 2.5
        : agySubmitCount <= 3;

    // Invariant 4: Codex lifecycle correlation_id must be traj_* (never raw UUID)
    const lifecycleRow = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN correlation_id IS NOT NULL AND correlation_id NOT LIKE 'traj_%' THEN 1 ELSE 0 END) AS nonTraj
         FROM behavior_facts
         ${whereSql ? `${whereSql} AND` : "WHERE"} event_name = 'agent.lifecycle.observed'`,
      )
      .get(...params) as { total: number; nonTraj: number | null };
    const codexLifecycleTotal = lifecycleRow?.total ?? 0;
    const codexLifecycleNonTrajCount = lifecycleRow?.nonTraj ?? 0;

    // Invariant 5 & 6: Live API Digest experience retention + Span temporal ordering
    let sampledTreeCount = 0;
    let attemptedTreeCount = 0;
    let digestExperienceViolationCount = 0;
    let temporalOrderingViolationCount = 0;
    const treeCheckDetails: string[] = [];
    const treeFetchErrors: string[] = [];

    if (client && sameInstanceVerified) {
      const sampleSessions =
        options.sessionIds && options.sessionIds.length > 0
          ? options.sessionIds.slice(0, 10)
          : (
              db
                .prepare(
                  `SELECT terminal_session_id, MAX(occurred_at_ms) AS last_ms
                   FROM behavior_facts
                   ${whereSql ? `${whereSql} AND` : "WHERE"} terminal_session_id IS NOT NULL
                   GROUP BY terminal_session_id
                   ORDER BY last_ms DESC
                   LIMIT 10`,
                )
                .all(...params) as Array<{ terminal_session_id: string }>
            ).map((r) => r.terminal_session_id);

      attemptedTreeCount = sampleSessions.length;
      for (const sid of sampleSessions) {
        try {
          const tree = await client.requestJson<TrajectoryTree>(
            `/api/trajectory/by-terminal/${encodeURIComponent(sid)}`,
          );
          sampledTreeCount += 1;
          const rootSpan = tree.spans.find((s) => s.kind === "root_terminal");
          const rootStartMs = rootSpan ? Date.parse(rootSpan.startedAt) : Date.parse(tree.createdAt);
          for (const span of tree.spans) {
            const sMs = Date.parse(span.startedAt);
            const eMs = span.endedAt ? Date.parse(span.endedAt) : sMs;
            if (
              (Number.isFinite(rootStartMs) && Number.isFinite(sMs) && sMs < rootStartMs) ||
              (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs < sMs)
            ) {
              temporalOrderingViolationCount += 1;
              if (treeCheckDetails.length < 5) {
                treeCheckDetails.push(
                  `order(${sid}/${span.spanId}: root=${rootSpan?.startedAt ?? tree.createdAt} start=${span.startedAt} end=${span.endedAt ?? ""})`,
                );
              }
            }
          }
          const hasExpSpans = tree.spans.some((s) => s.kind === "experience_inject");
          if (hasExpSpans) {
            try {
              const digest = await client.requestJson<TrajectoryDigest>(
                `/api/trajectory/by-terminal/${encodeURIComponent(sid)}/digest?maxBytes=4096`,
              );
              if (digest.byteLength > 4096 || digest.injectedExperiences.length < 1) {
                digestExperienceViolationCount += 1;
                if (treeCheckDetails.length < 5) {
                  treeCheckDetails.push(
                    `digest(${sid}: bytes=${digest.byteLength} exp=${digest.injectedExperiences.length})`,
                  );
                }
              }
            } catch (digestErr) {
              digestExperienceViolationCount += 1;
              if (treeCheckDetails.length < 5) {
                treeCheckDetails.push(
                  `digest_fetch_failed(${sid}: ${digestErr instanceof Error ? digestErr.message : String(digestErr)})`,
                );
              }
            }
          }
        } catch (treeErr) {
          if (treeFetchErrors.length < 5) {
            treeFetchErrors.push(
              `${sid}: ${treeErr instanceof Error ? treeErr.message : String(treeErr)}`,
            );
          }
        }
      }
    }

    // Invariant 7: Interactive terminal browser.* attribution
    // When --session-ids is specified, match BOTH terminal_session_id IN (...) AND
    // browser_group_id IN (deriveTerminalBrowserGroupId(sid)...) so unattributed
    // terminal browser rows (terminal_session_id IS NULL) are NOT filtered out.
    const browserClauses: string[] = [
      "event_name LIKE 'browser.%'",
      "browser_group_id LIKE 'browser-group-terminal-%'",
    ];
    const browserParams: unknown[] = [];
    if (options.from) {
      browserClauses.push("occurred_at_ms >= ?");
      browserParams.push(Date.parse(options.from));
    }
    if (options.to) {
      browserClauses.push("occurred_at_ms <= ?");
      browserParams.push(Date.parse(options.to));
    }
    if (options.sessionIds && options.sessionIds.length > 0) {
      const derivedGroupIds = options.sessionIds.map((sid) => deriveTerminalBrowserGroupId(sid));
      const sidPlaceholders = options.sessionIds.map(() => "?").join(", ");
      const gidPlaceholders = derivedGroupIds.map(() => "?").join(", ");
      browserClauses.push(
        `(terminal_session_id IN (${sidPlaceholders}) OR browser_group_id IN (${gidPlaceholders}))`,
      );
      browserParams.push(...options.sessionIds, ...derivedGroupIds);
    }
    const browserRow = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN terminal_session_id IS NULL THEN 1 ELSE 0 END) AS unattributed
         FROM behavior_facts
         WHERE ${browserClauses.join(" AND ")}`,
      )
      .get(...browserParams) as { total: number; unattributed: number | null };
    const terminalBrowserEventCount = browserRow?.total ?? 0;
    const terminalBrowserUnattributedCount = browserRow?.unattributed ?? 0;
    const terminalBrowserUnattributedRatio =
      terminalBrowserEventCount > 0
        ? round4(terminalBrowserUnattributedCount / terminalBrowserEventCount)
        : 0;

    const codexLifecycleRequired = Boolean(options.requireProviders?.includes("codex"));
    const treeEvidenceMissing = Boolean(
      client &&
        (!sameInstanceVerified ||
          (attemptedTreeCount > 0 && sampledTreeCount === 0) ||
          (options.sessionIds && options.sessionIds.length > 0 && treeFetchErrors.length > 0)),
    );
    const treeErrorSuffix = treeFetchErrors.length
      ? `; fetchErrors=[${treeFetchErrors.join("; ")}]`
      : client && !sameInstanceVerified
        ? "; skipped because same-instance verification failed"
        : "";

    // Assemble the 7 core invariants (+ instance/provider checks when requested)
    const invariants: RealityInvariantResult[] = [
      {
        id: "no_actor_other_misattribution",
        passed: actorOtherCount === 0,
        detail: `actor_agent='other' on agent/prompt events: ${actorOtherCount}`,
        metrics: { actorOtherCount },
      },
      {
        id: "agy_tool_unresolved_rate",
        passed: agyToolUnresolvedRatio < 0.05,
        detail: `agy unique tool calls=${agyToolUniqueCount}, unresolved=${agyToolUnresolvedCount} (${(agyToolUnresolvedRatio * 100).toFixed(1)}%, limit < 5%); raw captureLagRatio=${(agyToolCaptureLagRatio * 100).toFixed(1)}% (${agyToolRawNullRowCount}/${agyToolRawRowCount})`,
        metrics: {
          agyToolUniqueCount,
          agyToolUnresolvedCount,
          agyToolUnresolvedRatio,
          agyToolCaptureLagRatio,
        },
      },
      {
        id: "agy_prompt_inflation_bounded",
        passed: agyPromptBounded,
        detail: `agy submits=${agySubmitCount}, responses=${agyResponseCount}, ratio=${agySubmitToResponseRatio ?? "n/a"} (limit <= 2.5)`,
        metrics: {
          agySubmitCount,
          agyResponseCount,
          agySubmitToResponseRatio,
        },
      },
      {
        id: "codex_lifecycle_trajectory_correlation",
        passed:
          codexLifecycleNonTrajCount === 0 &&
          (!codexLifecycleRequired || codexLifecycleTotal > 0),
        detail: `agent.lifecycle.observed total=${codexLifecycleTotal}${codexLifecycleRequired ? " (required > 0 for codex)" : ""}, non-traj correlation_id=${codexLifecycleNonTrajCount}`,
        metrics: { codexLifecycleTotal, codexLifecycleNonTrajCount },
      },
      {
        id: "digest_preserves_injected_experience",
        passed: !treeEvidenceMissing && digestExperienceViolationCount === 0,
        detail: `sampledTrees=${sampledTreeCount}/${attemptedTreeCount}, digest experience/budget violations=${digestExperienceViolationCount}${treeErrorSuffix}`,
        metrics: { sampledTreeCount, attemptedTreeCount, digestExperienceViolationCount },
      },
      {
        id: "span_temporal_ordering",
        passed: !treeEvidenceMissing && temporalOrderingViolationCount === 0,
        detail: `sampledTrees=${sampledTreeCount}/${attemptedTreeCount}, span ordering violations=${temporalOrderingViolationCount}${treeCheckDetails.length ? ` [${treeCheckDetails.join("; ")}]` : ""}${treeErrorSuffix}`,
        metrics: { sampledTreeCount, attemptedTreeCount, temporalOrderingViolationCount },
      },
      {
        id: "browser_terminal_attribution",
        passed: terminalBrowserUnattributedRatio < 0.2,
        detail: `terminal browser.* events=${terminalBrowserEventCount}, unattributed=${terminalBrowserUnattributedCount} (${(terminalBrowserUnattributedRatio * 100).toFixed(1)}%, limit < 20%)`,
        metrics: {
          terminalBrowserEventCount,
          terminalBrowserUnattributedCount,
          terminalBrowserUnattributedRatio,
        },
      },
    ];

    if (client && !sameInstanceVerified) {
      invariants.unshift({
        id: "same_instance_binding",
        passed: false,
        detail: instanceMismatchDetail ?? "INSTANCE_DB_MISMATCH",
      });
    }

    if (options.requireProviders && options.requireProviders.length > 0) {
      const missing = options.requireProviders.filter((p) => !observedProviders.includes(p));
      invariants.push({
        id: "required_providers_present",
        passed: missing.length === 0,
        detail:
          missing.length === 0
            ? `All required providers observed: [${options.requireProviders.join(", ")}]`
            : `Missing required provider(s): [${missing.join(", ")}] (observed: [${observedProviders.join(", ")}])`,
      });
    }

    const passed = invariants.every((inv) => inv.passed);
    return {
      schemaVersion: 1,
      auditedAt,
      passed,
      ...(!passed && client && !sameInstanceVerified
        ? { failureCode: "INSTANCE_DB_MISMATCH" }
        : {}),
      instance: {
        backendBaseUrl: client?.baseUrl ?? null,
        serviceInstanceId: health?.serviceInstanceId ?? null,
        environmentKind: health?.environment?.kind ?? null,
        environmentInstanceId: health?.environment?.instanceId ?? null,
        sourceRevision: health?.sourceRevision ?? "unavailable",
        activityDbPath,
        sameInstanceVerified,
      },
      window: {
        from: options.from ?? null,
        to: options.to ?? null,
        sessionIds: options.sessionIds ?? [],
        totalFacts,
        observedProviders,
      },
      metrics: {
        agyToolUniqueCount,
        agyToolUnresolvedCount,
        agyToolUnresolvedRatio,
        agyToolRawRowCount,
        agyToolRawNullRowCount,
        agyToolCaptureLagRatio,
        agySubmitCount,
        agyResponseCount,
        agySubmitToResponseRatio,
        codexLifecycleTotal,
        codexLifecycleNonTrajCount,
        actorOtherCount,
        terminalBrowserEventCount,
        terminalBrowserUnattributedCount,
        terminalBrowserUnattributedRatio,
        sampledTreeCount,
        digestExperienceViolationCount,
        temporalOrderingViolationCount,
      },
      invariants,
    };
  } finally {
    db.close();
  }
}

export async function runTrajectoryRealityAuditCli(argv: string[]): Promise<number> {
  const flags = parseFlagMap(argv);
  const str = (key: string) => {
    const v = flags.get(key);
    return typeof v === "string" ? v : undefined;
  };
  const bool = (key: string) => {
    const v = flags.get(key);
    return typeof v === "boolean" ? v : v === "true" || v === "1";
  };

  const sessionIdsRaw = str("session-ids");
  const reqProvidersRaw = str("require-providers");
  const jsonOut = bool("json");

  const report = await runTrajectoryRealityAudit({
    target: str("target"),
    backendUrl: str("backend-url"),
    activityDbPath: str("activity-db"),
    from: str("from"),
    to: str("to"),
    sessionIds: sessionIdsRaw
      ? sessionIdsRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined,
    requireProviders: reqProvidersRaw
      ? reqProvidersRaw.split(",").map((s) => s.trim()).filter(Boolean)
      : undefined,
    dbOnly: bool("db-only"),
    json: jsonOut,
  });

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const status = report.passed ? "PASS" : `FAIL${report.failureCode ? ` (${report.failureCode})` : ""}`;
    console.log(
      `[trajectory:audit-live] ${status} | facts=${report.window.totalFacts} providers=[${report.window.observedProviders.join(",")}] instance=${report.instance.serviceInstanceId ?? "db-only"} rev=${report.instance.sourceRevision}`,
    );
    console.log(`  DB: ${report.instance.activityDbPath} (sameInstanceVerified=${report.instance.sameInstanceVerified})`);
    for (const inv of report.invariants) {
      console.log(`  ${inv.passed ? "✓" : "✗"} [${inv.id}] ${inv.detail}`);
    }
  }

  return report.passed ? EVAL_EXIT_CODES.OK : EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runTrajectoryRealityAuditCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exit(EVAL_EXIT_CODES.EVAL_FAILED_OR_VETO);
    });
}
