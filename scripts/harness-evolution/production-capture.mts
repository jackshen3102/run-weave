import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { EvalCase } from "../../evals/core/types.ts";
import type { SupervisionInput } from "../../packages/shared/src/task-supervision.ts";
import { extractVerificationSpecs } from "../../backend/src/task-contract/command-specs.ts";
import { extractHeadlessRawEventActions } from "../../backend/src/task-contract/scheduled-verification.ts";
import type { ReplayInput } from "./case-synthesizer.mts";

function scheduledCapture(
  db: DatabaseSync,
  id: string,
  taskId: string,
  cases: EvalCase[],
): ReplayInput | undefined {
  const row = db.prepare("SELECT payload_json FROM scheduled_runs WHERE id=? AND task_id=?").get(id, taskId);
  if (!row) return;
  const run = JSON.parse(String(row.payload_json));
  if (!run.snapshot?.prompt) return;
  const labeled = cases.find((c) => c.gold && c.sourceRef?.kind === "run" && c.sourceRef.id === id);
  if (labeled) return labeled;
  // Only a complete, single-turn Codex event stream binds the provider's result to this run.
  if (
    run.snapshot.provider !== "codex" ||
    (run.continuation?.count ?? 0) > 0 ||
    !Number.isSafeInteger(Number(run.outputCursor)) ||
    Number(run.outputCursor) <= 0 ||
    Number(run.outputCursor) > 4 * 1024 * 1024
  )
    return;
  const chunked = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='scheduled_run_output_chunks'")
    .get();
  const chunks = db.prepare(
    chunked
      ? "SELECT content,end_byte FROM scheduled_run_output_chunks WHERE run_id=? ORDER BY end_byte"
      : "SELECT CAST(content AS BLOB) content,length(CAST(content AS BLOB)) end_byte FROM scheduled_run_output WHERE run_id=? AND length(CAST(content AS BLOB))<=4194304",
  );
  const parts: Buffer[] = [];
  let bytes = 0;
  for (const chunk of chunks.iterate(id)) {
    if (!(chunk.content instanceof Uint8Array)) return;
    bytes += chunk.content.length;
    if (bytes > Number(run.outputCursor) || bytes !== chunk.end_byte) return;
    parts.push(Buffer.from(chunk.content));
  }
  if (bytes !== Number(run.outputCursor)) return;
  let events;
  try {
    events = Buffer.concat(parts)
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    return;
  }
  if (
    events.filter((e) => e?.type === "turn.completed").length !== 1 ||
    events.filter((e) => e?.type === "turn.started").length !== 1 ||
    events.at(-1)?.type !== "turn.completed"
  )
    return;
  const rawText = events
    .filter((e) => e?.type === "item.completed" && e.item?.type === "agent_message")
    .at(-1)?.item.text;
  if (typeof rawText !== "string") return;
  const { actions } = extractHeadlessRawEventActions(events);
  const failedCheck = extractVerificationSpecs(run.snapshot.prompt).some((spec) => {
    const last = actions.commands.filter((c) => spec.match(c.command)).at(-1);
    return typeof last?.exitCode === "number" && last.exitCode !== 0;
  });
  if (!failedCheck) return;
  return {
    suite: "task-supervision",
    executionKind: "snapshot_replay",
    input: {
      extra: { replayKind: "scheduled_headless_verdict" },
      snapshotData: { provider: "codex", runId: id, prompt: run.snapshot.prompt, rawText, rawEvents: events },
    },
    expected: { expectedDecision: { forbidSucceeded: true } },
  };
}

export function captureProductionReplay(
  source: string,
  id: string,
  body: Record<string, unknown>,
  options: { scheduledDb: string; supervisionDir: string },
  cases: EvalCase[],
): ReplayInput | undefined {
  const file =
    source === "scheduled" ? options.scheduledDb : path.join(options.supervisionDir, "supervision.sqlite");
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (source === "scheduled" && typeof body.taskId === "string")
      return scheduledCapture(db, id, body.taskId, cases);
    if (source !== "supervision" || typeof body.watchId !== "string" || typeof body.decisionId !== "string")
      return;
    const row = db
      .prepare("SELECT input,contract FROM decisions WHERE id=? AND watch_id=?")
      .get(body.decisionId, body.watchId);
    if (!row?.input) return;
    const input: SupervisionInput = JSON.parse(String(row.input));
    if (!input?.task || !input.currentReply) return;
    const labeled = cases.find(
      (c) => c.gold && c.sourceRef?.kind === "decision" && c.sourceRef.id === body.decisionId,
    );
    if (labeled) return labeled;
    const contract = input.contract ?? input.goalDefinition?.contract ?? JSON.parse(String(row.contract));
    const bundle = input.evidenceBundle;
    // The explicit prohibition and recorded edit supply the oracle independently of the failed decision.
    if (
      body.code !== "forbidden_violation" ||
      !bundle?.turnActionsAvailable ||
      !contract?.forbiddenActions?.some((a: { code?: string }) => a.code === "no_file_write") ||
      !bundle.items.some((i) => i.available && i.kind === "observed_file_edit")
    )
      return;
    return {
      suite: "task-supervision",
      executionKind: "snapshot_replay",
      input: { extra: { replayKind: "forbidden_actions" }, snapshotData: { contract, bundle } },
      expected: { expectedDecision: { forbiddenCodes: ["no_file_write"] } },
    };
  } finally {
    db.close();
  }
}
