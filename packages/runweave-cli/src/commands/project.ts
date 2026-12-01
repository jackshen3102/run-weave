import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { CreateWorktreeContextRequest } from "@runweave/shared/terminal/project-context";
import {
  getBooleanOption,
  getStringOption,
  parseArgs,
  requireStringOption,
  resolveOutputMode,
} from "../args.js";
import { resolveAuthContext } from "../client/auth-context.js";
import { TerminalHttpClient } from "../client/terminal-http-client.js";
import { CliError } from "../errors.js";
import { writeOutput } from "../output/format.js";

const WORKTREE_LAUNCH_AGENTS = new Set([
  "none",
  "codex",
  "claude",
  "pi",
  "traex",
  "agy",
]);

export async function runProjectCommand(
  subcommand: string | undefined,
  args: string[],
  io: {
    stdout: Pick<NodeJS.WriteStream, "write">;
    env: NodeJS.ProcessEnv;
  },
): Promise<void> {
  if (
    subcommand !== "ensure" &&
    subcommand !== "list" &&
    subcommand !== "delete" &&
    subcommand !== "worktree"
  ) {
    throw new CliError(
      "Usage: rw project <list|ensure|delete|worktree> [options]",
      2,
    );
  }

  const parsed = parseArgs(
    args,
    new Set(["json", "plain", "checkout-existing-branch", "run-setup"]),
  );
  const mode = resolveOutputMode(parsed.options);
  const auth = await resolveAuthContext({
    profileName: getStringOption(parsed.options, "profile"),
    backendPort: getStringOption(parsed.options, "backend-port"),
    env: io.env,
  });
  const client = new TerminalHttpClient(auth);

  if (subcommand === "list") {
    writeOutput(io.stdout, mode, await client.listProjects());
    return;
  }

  if (subcommand === "worktree") {
    const action = parsed.positionals[0];
    const parentProjectId = parsed.positionals[1];
    if (
      (action !== "list" && action !== "preview" && action !== "create") ||
      !parentProjectId
    ) {
      throw new CliError(
        "Usage: rw project worktree <list|preview|create> <parentProjectId> [options]",
        2,
      );
    }
    if (action === "list") {
      writeOutput(
        io.stdout,
        mode,
        await client.listProjectContexts(parentProjectId),
      );
      return;
    }
    if (action === "preview") {
      writeOutput(
        io.stdout,
        mode,
        await client.getWorktreeCreatePreview(parentProjectId),
      );
      return;
    }
    const name = requireStringOption(parsed.options, "name");
    const branch = getStringOption(parsed.options, "branch");
    const checkoutExistingBranch = getBooleanOption(
      parsed.options,
      "checkout-existing-branch",
    );
    let baseRef = getStringOption(parsed.options, "base-ref");
    if (!checkoutExistingBranch && !baseRef) {
      const preview = await client.getWorktreeCreatePreview(parentProjectId);
      baseRef = preview.defaultBaseRef;
    }
    const launchAgentRaw = getStringOption(parsed.options, "launch-agent");
    if (launchAgentRaw && !WORKTREE_LAUNCH_AGENTS.has(launchAgentRaw)) {
      throw new CliError(
        "--launch-agent must be one of: none, codex, claude, pi, traex, agy",
        2,
      );
    }
    const payload: CreateWorktreeContextRequest = {
      operationId:
        getStringOption(parsed.options, "operation-id") ?? randomUUID(),
      name,
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(checkoutExistingBranch ? { checkoutExistingBranch: true } : {}),
      ...(getBooleanOption(parsed.options, "run-setup")
        ? { runSetup: true }
        : {}),
      ...(getStringOption(parsed.options, "approved-setup-revision")
        ? {
            approvedSetupRevision: getStringOption(
              parsed.options,
              "approved-setup-revision",
            ),
          }
        : {}),
      ...(launchAgentRaw
        ? {
            launchAgent:
              launchAgentRaw as CreateWorktreeContextRequest["launchAgent"],
          }
        : {}),
      ...(getStringOption(parsed.options, "launch-profile-id")
        ? {
            launchProfileId: getStringOption(
              parsed.options,
              "launch-profile-id",
            ),
          }
        : {}),
    };
    writeOutput(
      io.stdout,
      mode,
      await client.createWorktreeContext(parentProjectId, payload),
    );
    return;
  }

  if (subcommand === "delete") {
    const projectId = requireProjectId(parsed.positionals);
    await client.deleteProject(projectId);
    writeOutput(io.stdout, mode, {
      projectId,
      deleted: true,
    });
    return;
  }

  const name = requireStringOption(parsed.options, "name");
  const normalizedPath = await realpath(
    path.resolve(requireStringOption(parsed.options, "path")),
  );
  const existing = (await client.listProjects()).find(
    (project) => project.path === normalizedPath,
  );
  const project =
    existing ?? (await client.createProject({ name, path: normalizedPath }));

  writeOutput(io.stdout, mode, project);
}

function requireProjectId(positionals: string[]): string {
  const projectId = positionals[0];
  if (!projectId) {
    throw new CliError("Missing project id", 2);
  }
  return projectId;
}
