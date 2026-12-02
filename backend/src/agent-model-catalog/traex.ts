import os from "node:os";
import { CliProbeRunner } from "../agent-providers/probe-runner";
import { traexModelCatalogFacet } from "../agent-providers/providers/traex/catalog";
import type { AgentCatalogProbe } from "./types";

export async function probeTraexCatalog(
  env: NodeJS.ProcessEnv,
): Promise<AgentCatalogProbe> {
  const probeRunner = new CliProbeRunner();
  try {
    return await traexModelCatalogFacet.probeCatalog({
      env,
      probeRunner,
      homedir: os.userInfo().homedir,
    });
  } finally {
    await probeRunner.dispose().catch(() => undefined);
  }
}
