import os from "node:os";
import { CliProbeRunner } from "../agent-providers/probe-runner";
import { codexModelCatalogFacet } from "../agent-providers/providers/codex/catalog";
import type { AgentCatalogProbe } from "./types";

export async function probeCodexCatalog(
  env: NodeJS.ProcessEnv,
): Promise<AgentCatalogProbe> {
  const probeRunner = new CliProbeRunner();
  try {
    return await codexModelCatalogFacet.probeCatalog({
      env,
      probeRunner,
      homedir: os.userInfo().homedir,
    });
  } finally {
    await probeRunner.dispose().catch(() => undefined);
  }
}
