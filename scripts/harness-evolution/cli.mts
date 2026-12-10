import { baselineRun, cleanMain } from "./candidate-prep.mts";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { EVAL_SUITES, manifest, openIncidentDb, stateHome } from "./private-store.mts";
import { harvestIncidents, readIncident } from "./incidents.mts";
import { synthesizeCase, reproduceOnMain, type ReplayInput } from "./case-synthesizer.mts";
import { readRunEvidence, readCalibration } from "./run-evidence.mts";
import { issueGateCertificate, type Tier } from "./gate-certificate.mts";

import {
  AUTONOMOUS_MIGRATION_HINT,
  cycle,
  resolveEvolutionLoopCliPath,
} from "./orchestrator.mts";
import { guardDiff } from "./diff-guard.mts";
import {
  installSchedule,
  runScheduledOnce,
  scheduleStatus,
  uninstallSchedule,
} from "./scheduler.mts";

const FORWARDED_EVOLUTION_COMMANDS = new Set([
  "autonomous",
  "daily",
  "weekly",
  "deploy",
  "evaluate",
  "status",
]);

const usage = `[DEPRECATED] Legacy harness-evolution CLI. Prefer unified autonomous evolution loop:
  pnpm evolution-loop -- harvest|evaluate|cycle|daily|weekly|deploy|status

pnpm harness-evolution -- <command> [options]
autonomous|daily|weekly|deploy|evaluate|status [args...]  -> forwards to scripts/evolution-loop/cli.mts
cycle [--mode off|autonomous|observe|pr_only] [--fingerprint SHA256] [--max-open-prs 2] [--max-prepare-candidates 5] [--max-attempts 2] [--required-runs 5]
      [--health-url URL] [--canary-url URL] [--review-backend-url URL] [--review-terminal ID] [--calibration REPORT_FILENAME] [--max-calls 30]
      (NOTE: observe and pr_only are deprecated legacy compatibility modes; prefer --mode autonomous or pnpm evolution-loop)
schedule install|uninstall|status|run-once [--mode observe|pr_only] [--interval-seconds 21600] [--plist-dir DIR] [--repo-root DIR] [--allow-worktree] [--label NAME] [--load] [--trigger periodic|manual]
sync-prs | verify-deploy [--mode autonomous|observe|pr_only] [--health-url URL] [--required-runs 5]
guard-diff --base-commit SHA --candidate-commit SHA --evidence-file FILE
cycle/sync-prs/verify-deploy accept --state-root DIR --scheduled-db FILE --supervision-dir DIR --code-reviews-state FILE.
harvest [--state-root DIR] [--index-path FILE] [--min-occurrences 2]
synthesize --fingerprint SHA256 --capture FILE [--split calibration|regression] [--state-root DIR]
reproduce --fingerprint SHA256 --suite SUITE [--before-run ID] [--state-root DIR]
certify --fingerprint SHA256 --suite SUITE --after-run ID --candidate-commit SHA --tier tier1_deterministic|tier2_live_calibrated
        [--calibration REPORT_FILENAME] [--min-case-trials 3] [--min-calibration-samples 30] [--state-root DIR]
Capture supplies suite-native executionKind, input and expected behavior. Private archives use RUNWEAVE_EVAL_HOME.
Reproduce runs a zero-call snapshot replay on clean main or reads a supplied baseline verifier archive.
Tier 1 expects snapshot cases with --max-calls 0. Tier 2 consumes live Judge trials and the matching calibration.
Certify reads verifier archives from clean main and writes certificate JSON to stdout.
Exit 0 success, 1 behavioral gate blocked, 2 invalid request or evidence.`;

async function run() {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    console.log(usage);
    return;
  }
  const cmd = args.shift();
  if (cmd && FORWARDED_EVOLUTION_COMMANDS.has(cmd)) {
    const mapped = cmd === "autonomous" ? "cycle" : cmd;
    const repo = manifest.resolveRepoRoot();
    const cliPath = resolveEvolutionLoopCliPath(repo);
    if (!existsSync(cliPath)) {
      console.error(AUTONOMOUS_MIGRATION_HINT);
      console.log(
        JSON.stringify({
          status: "migration_required",
          requestedCommand: cmd,
          mappedCommand: mapped,
          message: AUTONOMOUS_MIGRATION_HINT,
        }),
      );
      process.exitCode = 2;
      return;
    }
    console.warn(
      `[harness-evolution] Forwarding "${cmd}" to unified scripts/evolution-loop/cli.mts (${mapped}).`,
    );
    const backendDir = path.resolve(path.dirname(cliPath), "..", "..", "backend");
    const forwarded = spawnSync(
      "pnpm",
      ["--dir", backendDir, "exec", "tsx", cliPath, mapped, ...args],
      { cwd: repo, stdio: "inherit" },
    );
    process.exitCode = forwarded.status ?? 1;
    return;
  }
  const names = [
    "mode",
    "max-open-prs",
    "max-prepare-candidates",
    "max-attempts",
    "required-runs",
    "health-url",
    "canary-url",
    "review-backend-url",
    "review-terminal",
    "max-calls",
    "scheduled-db",
    "supervision-dir",
    "code-reviews-state",
    "base-commit",
    "evidence-file",
    "state-root",
    "index-path",
    "min-occurrences",
    "fingerprint",
    "capture",
    "split",
    "suite",
    "before-run",
    "after-run",
    "candidate-commit",
    "tier",
    "calibration",
    "min-case-trials",
    "min-calibration-samples",
    "interval-seconds",
    "plist-dir",
    "label",
    "trigger",
    "repo-root",
  ];
  const sub = cmd === "schedule" ? args.shift() : undefined;
  const optionSpecs: Record<string, { type: "string" | "boolean" }> = {
    ...Object.fromEntries(names.map((n) => [n, { type: "string" as const }])),
    load: { type: "boolean" as const },
    unload: { type: "boolean" as const },
    "allow-worktree": { type: "boolean" as const },
  };
  const { values } = parseArgs({
    args,
    options: optionSpecs,
  });
  const arg = (key: string) => {
    const v = values[key];
    if (typeof v !== "string" || !v) throw new Error("Missing --" + key);
    return v;
  };
  const root = typeof values["state-root"] === "string" ? values["state-root"] : stateHome();
  if (cmd === "schedule") {
    const optional = (key: string) => (typeof values[key] === "string" ? arg(key) : undefined);
    if (sub === "install") {
      console.log(
        JSON.stringify(
          await installSchedule({
            label: optional("label"),
            plistDir: optional("plist-dir"),
            repoRoot: optional("repo-root"),
            allowWorktree: values["allow-worktree"] === true,
            stateRoot: root,
            mode: (optional("mode") ?? "observe") as "observe" | "pr_only",
            intervalSeconds: values["interval-seconds"] ? Number(values["interval-seconds"]) : undefined,
            canaryUrl: optional("canary-url"),
            healthUrl: optional("health-url"),
            load: values.load === true,
          }),
        ),
      );
      return;
    }
    if (sub === "uninstall") {
      console.log(
        JSON.stringify(
          await uninstallSchedule({
            label: optional("label"),
            plistDir: optional("plist-dir"),
            unload: values.unload === true || values.load === true,
          }),
        ),
      );
      return;
    }
    if (sub === "status") {
      console.log(
        JSON.stringify(
          scheduleStatus({
            label: optional("label"),
            plistDir: optional("plist-dir"),
            stateRoot: root,
          }),
        ),
      );
      return;
    }
    if (sub === "run-once") {
      const trigger = (optional("trigger") ?? "manual") as "periodic" | "manual";
      if (trigger !== "periodic" && trigger !== "manual") throw new Error("Invalid --trigger");
      console.log(
        JSON.stringify(
          await runScheduledOnce({
            trigger,
            mode: optional("mode"),
            stateRoot: root,
            maxPrepareCandidates: Number(values["max-prepare-candidates"] ?? 5),
            maxOpenPrs: Number(values["max-open-prs"] ?? 2),
            maxAttempts: Number(values["max-attempts"] ?? 2),
            requiredRuns: Number(values["required-runs"] ?? 5),
            health: optional("health-url"),
            canaryUrl: optional("canary-url"),
            fingerprint: optional("fingerprint"),
            reviewBackendUrl: optional("review-backend-url"),
            reviewTerminal: optional("review-terminal"),
            calibration: optional("calibration"),
            maxCalls: Number(values["max-calls"] ?? 30),
            scheduledDb: optional("scheduled-db"),
            supervisionDir: optional("supervision-dir"),
            codeReviewsState: optional("code-reviews-state"),
          }),
        ),
      );
      return;
    }
    throw new Error("Unknown schedule action (expected install|uninstall|status|run-once)");
  }
  if (cmd === "cycle" || cmd === "sync-prs" || cmd === "verify-deploy") {
    const optional = (key: string) => (typeof values[key] === "string" ? arg(key) : undefined);
    const result = await cycle(
      {
        mode: optional("mode"),
        stateRoot: root,
        maxPrepareCandidates: Number(values["max-prepare-candidates"] ?? 5),
        maxOpenPrs: Number(values["max-open-prs"] ?? 2),
        maxAttempts: Number(values["max-attempts"] ?? 2),
        requiredRuns: Number(values["required-runs"] ?? 5),
        health: optional("health-url"),
        canaryUrl: optional("canary-url"),
        fingerprint: optional("fingerprint"),
        reviewBackendUrl: optional("review-backend-url"),
        reviewTerminal: optional("review-terminal"),
        calibration: optional("calibration"),
        maxCalls: Number(values["max-calls"] ?? 30),
        scheduledDb: optional("scheduled-db"),
        supervisionDir: optional("supervision-dir"),
        codeReviewsState: optional("code-reviews-state"),
      },
      cmd,
    );
    console.log(JSON.stringify(result));
    return;
  }
  if (cmd === "guard-diff") {
    const result = await guardDiff(
      process.cwd(),
      arg("base-commit"),
      arg("candidate-commit"),
      JSON.parse(readFileSync(arg("evidence-file"), "utf8")),
    );
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
    return;
  }
  if (cmd === "harvest") {
    console.log(
      JSON.stringify(
        harvestIncidents({
          stateRoot: root,
          indexPath: values["index-path"] as string | undefined,
          minOccurrences: Number(values["min-occurrences"] ?? 2),
        }),
      ),
    );
    return;
  }
  if (!["synthesize", "reproduce", "certify"].includes(cmd ?? "")) throw new Error("Unknown command");
  const fp = arg("fingerprint");
  const db = openIncidentDb(root);
  try {
    if (cmd === "synthesize") {
      const capture = JSON.parse(readFileSync(arg("capture"), "utf8")) as ReplayInput;
      const item = synthesizeCase(
        db,
        fp,
        capture,
        (values.split ?? "calibration") as "calibration" | "regression",
      );
      console.log(JSON.stringify({ caseId: item.id, suite: item.suite }));
      return;
    }
    const suite = EVAL_SUITES.find((s) => s === arg("suite"));
    if (!suite) throw new Error("Unknown eval suite");
    const repo = manifest.resolveRepoRoot();
    const mainCommit = await cleanMain(repo);
    const incident = readIncident(db, fp);
    if (!incident.caseId) throw new Error("Incident has no synthesized case");
    if (cmd === "reproduce") {
      console.log(
        JSON.stringify(
          await reproduceOnMain(db, fp, suite, {
            mainCommit,
            run: async (id) => {
              const runId = values["before-run"];
              if (typeof runId === "string") {
                await cleanMain(repo, mainCommit);
                return readRunEvidence(runId, suite, id).evidence;
              }
              const item = manifest.loadMergedCases(repo, suite).find((c) => c.id === id);
              if (item?.executionKind !== "snapshot_replay")
                throw new Error("Supply the isolated live baseline archive with --before-run");
              return baselineRun(repo, mainCommit, item, {});
            },
          }),
        ),
      );
      return;
    }
    if (!incident.beforeRunId) throw new Error("Missing reproduced baseline");
    const before = readRunEvidence(incident.beforeRunId, suite, incident.caseId);
    const after = readRunEvidence(arg("after-run"), suite, incident.caseId);
    const cert = issueGateCertificate({
      tier: arg("tier") as Tier,
      baseCommit: mainCommit,
      candidateCommit: arg("candidate-commit"),
      suite,
      caseId: incident.caseId,
      before: before.evidence,
      after: after.evidence,
      calibration: values.calibration ? readCalibration(arg("calibration"), suite, after) : null,
      minCaseTrials: Number(values["min-case-trials"] ?? 3),
      minCalibrationSamples: Number(values["min-calibration-samples"] ?? 30),
    });
    console.log(JSON.stringify(cert));
    if (!cert.passed) process.exitCode = 1;
  } finally {
    db.close();
  }
}
try {
  await run();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Invalid request");
  process.exitCode = 2;
}
