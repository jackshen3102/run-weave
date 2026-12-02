import os from "node:os";
import { CliProbeRunner } from "../agent-providers/probe-runner";
import {
  agyModelCatalogFacet,
  parseAgyModelsOutput,
} from "../agent-providers/providers/agy/catalog";
import type { AgentCatalogProbe } from "./types";

export { parseAgyModelsOutput };

export async function probeAgyCatalog(
  env: NodeJS.ProcessEnv,
): Promise<AgentCatalogProbe> {
  const probeRunner = new CliProbeRunner();
  try {
    return await agyModelCatalogFacet.probeCatalog({
      env,
      probeRunner,
      homedir: os.userInfo().homedir,
    });
  } finally {
    await probeRunner.dispose().catch(() => undefined);
  }
}
