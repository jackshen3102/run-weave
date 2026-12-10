import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { command, git } from "./commands.mts";
import type { EvolutionIncident } from "./incidents.mts";
import type { Lease } from "./lease.mts";

export async function stageRepairPatch(work: string, patchFile: string, lease: Lease) {
  lease.check();
  await git(work, "apply", "--check", "--index", patchFile);
  lease.check();
  await git(work, "apply", "--index", patchFile);
}
export async function proposeRepair(work: string, row: EvolutionIncident, lease: Lease) {
  const dir = await mkdtemp(path.join(tmpdir(), "rw-repair-"));
  try {
    const schema = path.join(dir, "schema.json"),
      reply = path.join(dir, "reply.json"),
      patchFile = path.join(dir, "repair.patch");
    await writeFile(
      schema,
      JSON.stringify({
        type: "object",
        properties: { patch: { type: "string" } },
        required: ["patch"],
        additionalProperties: false,
      }),
      { mode: 0o600 },
    );
    const prompt = `Inspect the reproduced ${row.suite} incident ${row.failureFingerprint}. Read local eval case ${row.caseId} and baseline archive ${row.beforeRunId} for the behavioral contract. Return the minimal product-code fix as a git-apply compatible unified diff with a/ and b/ paths and exact context. Keep private data, tests and verifier changes out of the patch. Inspect and verify the fix locally with full tool access. The orchestrator owns GitHub and deployments.`;
    await command(
      work,
      "codex",
      [
        "exec",
        "--dangerously-bypass-hook-trust",
        "--sandbox",
        "danger-full-access",
        "--config",
        'approval_policy="never"',
        "--ephemeral",
        "-C",
        work,
        "--output-schema",
        schema,
        "--output-last-message",
        reply,
        prompt,
      ],
      { timeout: 1_800_000 },
    );
    const { patch } = JSON.parse(await readFile(reply, "utf8"));
    if (
      typeof patch !== "string" ||
      !patch.startsWith("diff --git ") ||
      Buffer.byteLength(patch) > 4 * 1024 * 1024
    )
      throw new Error("Invalid repair patch");
    await writeFile(patchFile, patch.endsWith("\n") ? patch : patch + "\n", { mode: 0o600 });
    await stageRepairPatch(work, patchFile, lease);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
