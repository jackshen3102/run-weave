import type { TerminalPanelListItem, TerminalPanelWorkspace } from "@runweave/shared/terminal/panel";
import { getStringOption, requireStringOption } from "../args.js";
import type { TerminalHttpClient } from "../client/terminal-http-client.js";
import { CliError } from "../errors.js";
import { writeOutput, type OutputMode } from "../output/format.js";

export function resolvePanelIdentifier(
  workspace: TerminalPanelWorkspace,
  value: string,
): TerminalPanelListItem {
  const matches = workspace.panels.filter(
    (panel) =>
      panel.panelId === value || panel.alias === value || panel.role === value,
  );
  if (matches.length === 1) {
    return matches[0]!;
  }
  if (matches.length > 1) {
    throw new CliError(
      `Panel selector matches multiple panels: ${matches
        .map((panel) => panel.panelId)
        .join(", ")}`,
      4,
    );
  }
  throw new CliError(`Panel not found: ${value}`, 4);
}

export async function runTerminalPanelCommand(params: {
  client: TerminalHttpClient;
  positionals: string[];
  options: Record<string, string | boolean>;
  mode: OutputMode;
  stdout: Pick<NodeJS.WriteStream, "write">;
}): Promise<void> {
  const panelCommand = params.positionals[0];
  const terminalSessionId = params.positionals[1];
  if (!panelCommand || !terminalSessionId) {
    throw new CliError(
      "Usage: rw terminal panel <list|split|focus|close> <terminalSessionId>",
      2,
    );
  }

  if (panelCommand === "list") {
    writeOutput(
      params.stdout,
      params.mode,
      await params.client.listPanels(terminalSessionId),
    );
    return;
  }

  if (panelCommand === "split") {
    const workspace = await params.client.listPanels(terminalSessionId);
    const from = getStringOption(params.options, "from");
    const direction = requireStringOption(params.options, "direction");
    if (direction !== "right" && direction !== "down") {
      throw new CliError("--direction must be one of: right, down", 2);
    }
    const sourcePanel = from
      ? resolvePanelIdentifier(workspace, from)
      : workspace.panels.find((panel) => panel.focused) ?? workspace.panels[0];
    const result = await params.client.createPanel(terminalSessionId, {
      sourcePanelId: sourcePanel?.panelId,
      direction,
      alias: getStringOption(params.options, "alias") ?? null,
      role: getStringOption(params.options, "role") ?? null,
    });
    writeOutput(params.stdout, params.mode, result);
    return;
  }

  if (panelCommand === "focus") {
    const target =
      params.positionals[2] ?? getStringOption(params.options, "panel");
    if (!target) {
      throw new CliError("Missing panel id or alias", 2);
    }
    const workspace = await params.client.listPanels(terminalSessionId);
    const panel = resolvePanelIdentifier(workspace, target);
    writeOutput(
      params.stdout,
      params.mode,
      await params.client.focusPanel(terminalSessionId, panel.panelId),
    );
    return;
  }

  if (panelCommand === "close") {
    const target =
      params.positionals[2] ?? getStringOption(params.options, "panel");
    if (!target) {
      throw new CliError("Missing panel id or alias", 2);
    }
    const workspace = await params.client.listPanels(terminalSessionId);
    const panel = resolvePanelIdentifier(workspace, target);
    writeOutput(
      params.stdout,
      params.mode,
      await params.client.closePanel(terminalSessionId, panel.panelId),
    );
    return;
  }

  throw new CliError(`Unknown terminal panel command: ${panelCommand}`, 2);
}
