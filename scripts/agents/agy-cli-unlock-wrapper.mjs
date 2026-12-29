#!/usr/bin/env node

import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vendorRoot = fileURLToPath(
  new URL("./vendor/antigravity-hakimi/", import.meta.url),
);
const upstreamCli = createRequire(import.meta.url)(
  path.join(vendorRoot, "scripts", "cli-unlock.js"),
);

function parseArgs(argv) {
  const options = { action: "analyze", binary: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--analyze") options.action = "analyze";
    else if (arg === "--apply") options.action = "apply";
    else if (arg === "--json") options.json = true;
    else if (arg === "--binary") options.binary = argv[++index] ?? null;
    else if (!arg.startsWith("--") && !options.binary) options.binary = arg;
    else throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.binary) throw new Error("缺少 --binary <path>");

  const result =
    options.action === "apply"
      ? upstreamCli.applyAgyCliUnlock({ binaryPath: options.binary })
      : upstreamCli.analyzeAgyCli(options.binary, {
          binaryPath: options.binary,
        });
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else console.log(result.message || result.error || result.status);
  process.exitCode = result.ok === false ? 1 : 0;
}

main();
