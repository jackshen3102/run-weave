import { writeFile } from "node:fs/promises";
import type {
  AtifTrajectoryExport,
  TrajectoryDigest,
  TrajectoryTree,
} from "@runweave/shared/trajectory";
import {
  getStringOption,
  parseArgs,
  resolveOutputMode,
} from "../args.js";
import { resolveAuthContext } from "../client/auth-context.js";
import { CliError } from "../errors.js";
import { writeOutput } from "../output/format.js";

type TrajectoryIo = {
  stdout: Pick<NodeJS.WriteStream, "write">;
  stderr: Pick<NodeJS.WriteStream, "write">;
  stdin: NodeJS.ReadStream;
  env: NodeJS.ProcessEnv;
};

function queryString(values: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  const encoded = query.toString();
  return encoded ? `?${encoded}` : "";
}

function resolveTarget(
  options: Record<string, string | boolean>,
  positionals: string[],
  env: NodeJS.ProcessEnv,
): { kind: "terminal"; id: string } | { kind: "trajectory"; id: string } {
  const terminalOpt = getStringOption(options, "terminal");
  const positionalId = positionals[0]?.trim();
  if (terminalOpt && positionalId) {
    throw new CliError("Pass either --terminal <id> or <trajectoryId>, not both", 2);
  }
  if (terminalOpt) {
    return { kind: "terminal", id: terminalOpt };
  }
  if (positionalId) {
    return { kind: "trajectory", id: positionalId };
  }
  const envTerminal = env.RUNWEAVE_TERMINAL_SESSION_ID?.trim();
  if (envTerminal) {
    return { kind: "terminal", id: envTerminal };
  }
  throw new CliError(
    "Missing target: pass --terminal <id> or <trajectoryId> (or run inside a managed Runweave terminal)",
    2,
  );
}

function formatTreePlain(tree: TrajectoryTree): string {
  const lines: string[] = [
    `Trajectory: ${tree.trajectoryId}`,
    `Root Terminal: ${tree.rootTerminalSessionId}`,
    ...(tree.projectId ? [`Project: ${tree.projectId}`] : []),
    `Window: ${tree.createdAt} -> ${tree.updatedAt}`,
    `Sources: ${Object.entries(tree.sourceStatus)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")}`,
    `Spans (${tree.spans.length}):`,
  ];
  for (const span of tree.spans) {
    const duration =
      span.durationMs !== undefined ? ` (${Math.round(span.durationMs)}ms)` : "";
    const agent = span.agent ? ` [${span.agent}]` : "";
    const term = span.terminalSessionId ? ` term=${span.terminalSessionId}` : "";
    const code = span.code ? ` code=${span.code}` : "";
    lines.push(
      `  - [${span.status}] ${span.kind}${agent}: ${span.label}${duration}${code}${term}`,
    );
  }
  return lines.join("\n");
}

function formatDigestPlain(digest: TrajectoryDigest): string {
  const lines: string[] = [
    `Trajectory Digest: ${digest.trajectoryId}`,
    `Root Terminal: ${digest.rootTerminalSessionId} (${digest.terminalCount} terminal(s), ${digest.durationSec}s, ${digest.byteLength} B${digest.truncated ? ", truncated" : ""})`,
  ];
  if (digest.subtasks.length > 0) {
    lines.push("Subtasks:");
    for (const sub of digest.subtasks) {
      lines.push(
        `  - [${sub.status}] ${sub.taskId}: ${sub.goal}${sub.summary ? ` — ${sub.summary}` : ""}`,
      );
    }
  }
  if (digest.reviews.length > 0) {
    lines.push("Reviews:");
    for (const rev of digest.reviews) {
      const findings =
        rev.findingCount !== undefined && rev.findingCount !== null
          ? ` findings=${rev.findingCount}`
          : "";
      const note = rev.blocker
        ? ` blocker=${rev.blocker}`
        : rev.summary
          ? ` — ${rev.summary}`
          : "";
      lines.push(`  - [${rev.status}] ${rev.kind} r${rev.round}${findings}${note}`);
    }
  }
  if (digest.editedFiles.length > 0) {
    lines.push(`Edited Files: ${digest.editedFiles.join(", ")}`);
  }
  if (digest.verificationCommands.length > 0) {
    lines.push("Verification Commands:");
    for (const cmd of digest.verificationCommands) {
      const code = cmd.exitCode !== null ? `exit=${cmd.exitCode}` : cmd.status;
      lines.push(`  - ${cmd.command} (${code})`);
    }
  }
  if (digest.recentFailures.length > 0) {
    lines.push("Recent Failures:");
    for (const fail of digest.recentFailures) {
      lines.push(`  - ${fail.label}${fail.code ? ` (${fail.code})` : ""}`);
    }
  }
  if (digest.supervisionSummary) {
    lines.push(`Supervision: ${digest.supervisionSummary}`);
  }
  if (digest.injectedExperiences.length > 0) {
    lines.push(`Injected Experiences: ${digest.injectedExperiences.join(", ")}`);
  }
  return lines.join("\n");
}

export async function runTrajectoryCommand(
  subcommand: string | undefined,
  args: string[],
  io: TrajectoryIo,
): Promise<void> {
  if (subcommand === "--help" || subcommand === "-h") {
    io.stdout.write(
      [
        "Usage: rw trajectory <show|digest|export> [--terminal <id> | <trajectoryId>] [options]",
        "",
        "Subcommands:",
        "  show    Show full cross-terminal trajectory tree (--max-spans <n>, --json)",
        "  digest  Show redacted <4 KiB trajectory digest (--max-bytes <n>, --json)",
        "  export  Export ATIF v1.8 lightweight trajectory JSON (--format atif, --out <path>, --json)",
      ].join("\n") + "\n",
    );
    return;
  }
  if (!subcommand) {
    throw new CliError(
      "Usage: rw trajectory <show|digest|export> [--terminal <id> | <trajectoryId>] [options]",
      2,
    );
  }

  const parsed = parseArgs(args, new Set(["json", "plain"]));
  const mode = resolveOutputMode(parsed.options);
  const target = resolveTarget(parsed.options, parsed.positionals, io.env);
  const auth = await resolveAuthContext({
    profileName: getStringOption(parsed.options, "profile"),
    backendPort: getStringOption(parsed.options, "backend-port"),
    env: io.env,
  });

  const basePath =
    target.kind === "terminal"
      ? `/api/trajectory/by-terminal/${encodeURIComponent(target.id)}`
      : `/api/trajectory/${encodeURIComponent(target.id)}`;

  if (subcommand === "show") {
    const maxSpansRaw = getStringOption(parsed.options, "max-spans");
    const maxSpans = maxSpansRaw ? Number(maxSpansRaw) : undefined;
    if (maxSpans !== undefined && (!Number.isInteger(maxSpans) || maxSpans < 1)) {
      throw new CliError("--max-spans must be a positive integer", 2);
    }
    const tree = await auth.requestJson<TrajectoryTree>(
      `${basePath}${queryString({ maxSpans })}`,
    );
    if (mode === "json") {
      writeOutput(io.stdout, "json", tree);
    } else {
      io.stdout.write(`${formatTreePlain(tree)}\n`);
    }
    return;
  }

  if (subcommand === "digest") {
    const maxBytesRaw = getStringOption(parsed.options, "max-bytes");
    const maxBytes = maxBytesRaw ? Number(maxBytesRaw) : undefined;
    if (maxBytes !== undefined && (!Number.isInteger(maxBytes) || maxBytes < 256)) {
      throw new CliError("--max-bytes must be an integer >= 256", 2);
    }
    const digest = await auth.requestJson<TrajectoryDigest>(
      `${basePath}/digest${queryString({ maxBytes, format: "json" })}`,
    );
    if (mode === "json") {
      writeOutput(io.stdout, "json", digest);
    } else {
      io.stdout.write(`${formatDigestPlain(digest)}\n`);
    }
    return;
  }

  if (subcommand === "export") {
    const format = getStringOption(parsed.options, "format") ?? "atif";
    if (format !== "atif") {
      throw new CliError(`Unsupported export format: ${format} (expected: atif)`, 2);
    }
    const outPath = getStringOption(parsed.options, "out");
    const exported = await auth.requestJson<AtifTrajectoryExport>(
      `${basePath}/export${queryString({ format })}`,
    );
    const serialized = `${JSON.stringify(exported, null, 2)}\n`;
    if (outPath) {
      await writeFile(outPath, serialized, "utf8");
      if (mode === "json") {
        writeOutput(io.stdout, "json", {
          ok: true,
          format,
          outPath,
          trajectoryId: exported.trajectory_id,
          totalSteps: exported.final_metrics.total_steps,
          subagentTrajectories: exported.subagent_trajectories.length,
        });
      } else {
        io.stdout.write(`Exported ATIF trajectory to ${outPath}\n`);
      }
      return;
    }
    io.stdout.write(serialized);
    return;
  }

  throw new CliError(
    `Unknown trajectory subcommand: ${subcommand}. Usage: rw trajectory <show|digest|export> [options]`,
    2,
  );
}
