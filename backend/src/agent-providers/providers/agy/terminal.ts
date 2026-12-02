import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { resolveAgyConfiguration } from "@runweave/config-node/agy";
import { listAllAgentCommandNames } from "@runweave/shared/agent-providers";
import type { TerminalAgentModelOption } from "@runweave/shared/terminal/agent-settings";
import type { TerminalAgentFacet, TerminalModelSelection } from "../../types";
import {
  matchModelSelection,
  withDefaultModelEffort,
} from "../codex/terminal";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function agyModelReplies(screen: string): string[] {
  const startup =
    Array.from(screen.matchAll(/^.*\bAntigravity CLI \d/gm)).at(-1)?.index ?? 0;
  return screen
    .slice(startup)
    .split(/^> \/model[ \t]*$/m)
    .slice(1)
    .map(
      (reply) =>
        /^\n +⎿ +Model (?:already )?set to\b([^\n]*(?:\n {5}\S[^\n]*)*)/u
          .exec(reply)?.[1]
          ?.trim()
          .replace(/\s+/g, " ") ?? "",
    );
}

function readAgyScreenModel(
  screen: string,
  models: readonly TerminalAgentModelOption[],
): TerminalModelSelection | null {
  const footer =
    /^\? for shortcuts[ \t]+(?:(?:accept-edits|plan) · )?(.+) · (low|medium|high|xhigh|max) *$/m.exec(
      screen,
    );
  if (footer) {
    const visible = matchModelSelection(models, `${footer[1]} (${footer[2]})`);
    if (visible) return visible;
  }
  const reply = agyModelReplies(screen).filter(Boolean).at(-1);
  if (reply) return matchModelSelection(models, reply);
  const banner = Array.from(
    screen.matchAll(/^.*\bAntigravity CLI \d[^\n]*\n([^\n]*\n){0,2}([^\n]+)$/gm),
  ).at(-1);
  if (!banner) return null;
  const shown = models.find((model) =>
    banner[0]
      .split("\n")
      .slice(1)
      .some((line) => line.trimEnd().endsWith(model.label)),
  );
  return shown ? matchModelSelection(models, shown.id) : null;
}

async function readAgyCurrentModel(
  target: { threadId: string },
  models: readonly TerminalAgentModelOption[],
): Promise<TerminalModelSelection | null> {
  const { brainDirectory } = resolveAgyConfiguration();
  const directory = path.join(brainDirectory, target.threadId);
  try {
    const transcript = await readFile(
      path.join(directory, ".system_generated", "logs", "transcript.jsonl"),
      "utf8",
    );
    for (const line of transcript.trim().split(/\r?\n/).reverse()) {
      try {
        const row = JSON.parse(line) as {
          source?: string;
          type?: string;
          model?: string;
        };
        if (
          row.source === "MODEL" &&
          row.type === "PLANNER_RESPONSE" &&
          row.model
        ) {
          return matchModelSelection(models, row.model);
        }
      } catch {
        /* Ignore incomplete transcript rows. */
      }
    }
  } catch {
    /* A recent conversation may only have metadata. */
  }
  try {
    const meta = JSON.parse(
      await readFile(path.join(directory, ".runweave-agy-meta.json"), "utf8"),
    ) as { modelName?: string };
    return matchModelSelection(models, meta.modelName);
  } catch {
    return null;
  }
}

async function readAgyDefaultModel(
  models: readonly TerminalAgentModelOption[],
): Promise<TerminalModelSelection | null> {
  const { configDirectory } = resolveAgyConfiguration();
  const config = JSON.parse(
    await readFile(path.join(configDirectory, "settings.json"), "utf8"),
  ) as { model?: string; effort?: string };
  const configured = matchModelSelection(models, config.model, config.effort);
  return configured ? withDefaultModelEffort(configured, models) : null;
}

export async function resolveAgyResumeTarget(
  threadId: string,
  context?: { resolveRootId?: (id: string) => string },
): Promise<string> {
  const normalized = threadId.trim();
  if (!UUID_PATTERN.test(normalized)) {
    throw new Error("Invalid agy conversation ID");
  }
  const targetId = context?.resolveRootId
    ? context.resolveRootId(normalized)
    : normalized;
  const { brainDirectory } = resolveAgyConfiguration();
  const rootReal = await realpath(brainDirectory).catch(() => null);
  if (!rootReal) {
    throw new Error("agy brain directory is unavailable");
  }
  const logsDir = path.join(brainDirectory, targetId, ".system_generated", "logs");
  for (const filename of ["transcript_full.jsonl", "transcript.jsonl"]) {
    const transcriptPath = path.join(logsDir, filename);
    const stat = await lstat(transcriptPath).catch(() => null);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    const resolved = await realpath(transcriptPath).catch(() => null);
    if (!resolved || !resolved.startsWith(`${rootReal}${path.sep}`)) {
      throw new Error(
        "agy conversation transcript path is outside brain directory",
      );
    }
    return targetId;
  }
  throw new Error(`Saved agy conversation transcript not found: ${targetId}`);
}

export const agyTerminalFacet: TerminalAgentFacet = {
  kind: "agy",
  commandNames: listAllAgentCommandNames("agy"),
  controlledLaunchKind: "agy_file_hooks",
  supportsFork: false,
  supportsLiveSettings: true,
  supportsSideChat: false,

  buildModelArgs({ model, effort }) {
    return [
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
    ];
  },

  resolveResumeTarget: resolveAgyResumeTarget,
  readScreenModel: readAgyScreenModel,
  readCurrentModel: readAgyCurrentModel,
  readDefaultModel: (_target, models) => readAgyDefaultModel(models),
};
