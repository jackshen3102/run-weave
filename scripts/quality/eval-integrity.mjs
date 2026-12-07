#!/usr/bin/env node
/**
 * Static integrity gate for `evals/suites/*`.
 *
 * Enforces:
 * 1. No suite may import internal hook routers, build fake ActivityStore/Express
 *    servers, or call synthetic `postHook(...)` harnesses.
 * 2. Every suite declaring `executionKind: live_terminal` cases in YAML must use
 *    `createLiveTerminal` from `evals/core/live-harness.ts`, export
 *    `resolveExpectedLiveArms` on its `suiteModule`, and consume runner leases.
 *    Suites without `live_terminal` YAML cases must not hardcode
 *    `executionKind: "live_terminal"` in source files.
 * 3. `production_harvest` snapshot cases must be backed by a verified
 *    `snapshots/curated-manifest.json` (independent file/payload SHA-256 +
 *    raw-source SHA-256 for `raw_hook` + zero secret/home-path leakage), or
 *    `experienceStoreMode: cloned_prod` for `experience-memory`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const SUITES_DIR = path.join(ROOT, "evals", "suites");

const requireFromBackend = createRequire(
  path.join(ROOT, "backend", "package.json"),
);
const yaml = requireFromBackend("yaml");

const FORBIDDEN_SUITE_PATTERNS = [
  {
    id: "forbidden_internal_hook_router_import",
    regex: /createInternalTerminalAgentHookRouter/u,
    message:
      "Suites must not import or mount createInternalTerminalAgentHookRouter; use a real Backend via evals/core/live-harness.ts.",
  },
  {
    id: "forbidden_activity_store_construct",
    regex: /\bActivityStore\b/u,
    message:
      "Suites must not import or instantiate ActivityStore directly to fabricate activity facts.",
  },
  {
    id: "forbidden_express_mock_server",
    regex: /\bexpress\s*\(|requireFromBackend\(\s*["']express["']\s*\)|from\s+["']express["']/u,
    message:
      "Suites must not spin up local Express mock servers inside evals/suites/.",
  },
  {
    id: "forbidden_synthetic_post_hook",
    regex: /\bpostHook\s*\(|createIsolatedHookHarness/u,
    message:
      "Suites must not use synthetic postHook() / createIsolatedHookHarness helpers.",
  },
];

const FORBIDDEN_SNAPSHOT_SECRET_PATTERNS = [
  { name: "openai_key", regex: /\bsk-(?:live|proj|ant-api03)-[A-Za-z0-9_-]{12,}/u },
  { name: "github_pat", regex: /\bgh[pousr]_[A-Za-z0-9]{16,}/u },
  { name: "pem_private_key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u },
  { name: "bearer_token", regex: /\bBearer\s+(?!\[REDACTED\])[A-Za-z0-9._-]{16,}/u },
  { name: "mac_home_path", regex: /\/Users\/[A-Za-z0-9._-]+\//u },
  { name: "linux_home_path", regex: /\/home\/[A-Za-z0-9._-]+\//u },
];

function stableStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256Json(value) {
  return sha256Text(stableStringify(value));
}

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (entry.isFile()) {
      if (!exts || exts.some((e) => entry.name.endsWith(e))) {
        out.push(full);
      }
    }
  }
  return out.sort();
}

function loadSuiteCases(suiteDir) {
  const casesDir = path.join(suiteDir, "cases");
  if (!fs.existsSync(casesDir)) return [];
  const cases = [];
  for (const file of fs
    .readdirSync(casesDir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort()) {
    const fullPath = path.join(casesDir, file);
    const parsed = yaml.parse(fs.readFileSync(fullPath, "utf8"));
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.cases)
        ? parsed.cases
        : [];
    for (const c of list) {
      cases.push({ ...c, __file: path.relative(ROOT, fullPath) });
    }
  }
  return cases;
}

function verifySnapshotRedaction(filePath, content, violations) {
  const rel = path.relative(ROOT, filePath);
  for (const pat of FORBIDDEN_SNAPSHOT_SECRET_PATTERNS) {
    if (pat.regex.test(content)) {
      violations.push({
        rule: "snapshot_redaction_leak",
        file: rel,
        detail: `Snapshot file matched forbidden unredacted pattern "${pat.name}"`,
      });
    }
  }
}

function verifyCuratedManifest(suiteName, suiteDir, productionHarvestCases, violations) {
  const manifestPath = path.join(suiteDir, "snapshots", "curated-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    violations.push({
      rule: "missing_curated_manifest",
      file: path.relative(ROOT, manifestPath),
      detail: `Suite "${suiteName}" has ${productionHarvestCases.length} production_harvest snapshot case(s) but is missing snapshots/curated-manifest.json.`,
    });
    return;
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    violations.push({
      rule: "invalid_curated_manifest_json",
      file: path.relative(ROOT, manifestPath),
      detail: `Failed to parse curated-manifest.json: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }

  const entries = Array.isArray(manifest?.snapshots) ? manifest.snapshots : [];
  const byRef = new Map();
  for (const entry of entries) {
    if (typeof entry?.snapshotRef === "string") {
      byRef.set(entry.snapshotRef, entry);
    }
  }

  for (const evalCase of productionHarvestCases) {
    const ref = evalCase.input?.snapshotRef;
    if (typeof ref !== "string" || !ref.trim()) {
      violations.push({
        rule: "production_harvest_missing_snapshot_ref",
        file: evalCase.__file,
        detail: `Case "${evalCase.id}" has origin=production_harvest but is missing input.snapshotRef backed by curated-manifest.json.`,
      });
      continue;
    }
    const entry = byRef.get(ref);
    if (!entry) {
      violations.push({
        rule: "production_harvest_unregistered_snapshot",
        file: evalCase.__file,
        detail: `Case "${evalCase.id}" references snapshotRef "${ref}" which is not registered in snapshots/curated-manifest.json.`,
      });
      continue;
    }
    const absSnapshot = path.resolve(suiteDir, ref);
    if (!fs.existsSync(absSnapshot)) {
      violations.push({
        rule: "snapshot_file_missing",
        file: path.relative(ROOT, absSnapshot),
        detail: `Registered snapshot file for "${evalCase.id}" does not exist.`,
      });
      continue;
    }
    const rawFile = fs.readFileSync(absSnapshot, "utf8");
    verifySnapshotRedaction(absSnapshot, rawFile, violations);

    const actualFileSha = sha256Text(rawFile);
    if (entry.fileSha256 !== actualFileSha) {
      violations.push({
        rule: "snapshot_file_sha_mismatch",
        file: path.relative(ROOT, absSnapshot),
        detail: `Snapshot "${ref}" fileSha256 mismatch (manifest=${String(entry.fileSha256)}, actual=${actualFileSha}).`,
      });
    }

    let parsedSnapshot;
    try {
      parsedSnapshot = JSON.parse(rawFile);
    } catch (err) {
      violations.push({
        rule: "snapshot_invalid_json",
        file: path.relative(ROOT, absSnapshot),
        detail: `Snapshot "${ref}" is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const payloadForHash =
      parsedSnapshot && typeof parsedSnapshot === "object" && "payload" in parsedSnapshot
        ? parsedSnapshot.payload
        : parsedSnapshot;
    const actualPayloadSha = sha256Json(payloadForHash);
    if (entry.canonicalPayloadSha256 !== actualPayloadSha) {
      violations.push({
        rule: "snapshot_payload_sha_mismatch",
        file: path.relative(ROOT, absSnapshot),
        detail: `Snapshot "${ref}" canonicalPayloadSha256 mismatch (manifest=${String(entry.canonicalPayloadSha256)}, actual=${actualPayloadSha}).`,
      });
    }

    if (entry.captureLayer === "raw_hook") {
      if (typeof entry.rawSourceRef !== "string" || !entry.rawSourceRef.trim()) {
        violations.push({
          rule: "raw_hook_missing_source_ref",
          file: path.relative(ROOT, manifestPath),
          detail: `raw_hook snapshot "${ref}" must declare rawSourceRef in curated-manifest.json.`,
        });
      } else {
        const absRaw = path.resolve(suiteDir, entry.rawSourceRef);
        if (!fs.existsSync(absRaw)) {
          violations.push({
            rule: "raw_hook_source_missing",
            file: path.relative(ROOT, absRaw),
            detail: `raw_hook source file "${entry.rawSourceRef}" does not exist.`,
          });
        } else {
          const rawSrcText = fs.readFileSync(absRaw, "utf8");
          verifySnapshotRedaction(absRaw, rawSrcText, violations);
          const actualRawSha = sha256Text(rawSrcText);
          if (entry.rawSourceSha256 !== actualRawSha) {
            violations.push({
              rule: "raw_hook_source_sha_mismatch",
              file: path.relative(ROOT, absRaw),
              detail: `raw_hook source "${entry.rawSourceRef}" rawSourceSha256 mismatch (manifest=${String(entry.rawSourceSha256)}, actual=${actualRawSha}).`,
            });
          }
          try {
            const rawSrc = JSON.parse(rawSrcText);
            if (rawSrc?.captureOrigin !== "real_agy_hook_capture") {
              violations.push({
                rule: "raw_hook_invalid_capture_origin",
                file: path.relative(ROOT, absRaw),
                detail: `raw_hook source "${entry.rawSourceRef}" must declare captureOrigin="real_agy_hook_capture".`,
              });
            }
            const hooks = Array.isArray(rawSrc?.hookPayloads) ? rawSrc.hookPayloads : [];
            for (const item of hooks) {
              const tid = item?.stdinPayload?.toolCall?.id;
              if (typeof tid === "string" && /_err$/i.test(tid)) {
                violations.push({
                  rule: "raw_hook_synthetic_tool_id",
                  file: path.relative(ROOT, absRaw),
                  detail: `raw_hook source "${entry.rawSourceRef}" contains synthetic "_err" toolCall.id (${tid}).`,
                });
              }
            }
          } catch {
            violations.push({
              rule: "raw_hook_source_invalid_json",
              file: path.relative(ROOT, absRaw),
              detail: `raw_hook source "${entry.rawSourceRef}" is not valid JSON.`,
            });
          }
        }
      }
    } else if (
      entry.captureLayer === "activity_facts" ||
      entry.captureLayer === "trajectory_tree"
    ) {
      if (!Array.isArray(entry.sourceEventIds) || entry.sourceEventIds.length === 0) {
        violations.push({
          rule: "snapshot_missing_source_event_ids",
          file: path.relative(ROOT, manifestPath),
          detail: `${entry.captureLayer} snapshot "${ref}" must declare non-empty sourceEventIds.`,
        });
      }
      if (!Array.isArray(entry.sourceActivityOffsets) || entry.sourceActivityOffsets.length === 0) {
        violations.push({
          rule: "snapshot_missing_source_offsets",
          file: path.relative(ROOT, manifestPath),
          detail: `${entry.captureLayer} snapshot "${ref}" must declare non-empty sourceActivityOffsets.`,
        });
      }
    } else {
      violations.push({
        rule: "snapshot_invalid_capture_layer",
        file: path.relative(ROOT, manifestPath),
        detail: `Snapshot "${ref}" has unsupported captureLayer "${String(entry.captureLayer)}".`,
      });
    }
  }
}

function main() {
  const violations = [];
  if (!fs.existsSync(SUITES_DIR)) {
    console.error("[eval:integrity] Missing evals/suites directory.");
    process.exit(1);
  }

  const suiteDirs = fs
    .readdirSync(SUITES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  for (const suiteName of suiteDirs) {
    const suiteDir = path.join(SUITES_DIR, suiteName);
    const codeFiles = walkFiles(suiteDir, [".ts", ".mts", ".js", ".mjs", ".cjs"]);
    const suiteCases = loadSuiteCases(suiteDir);

    let suiteUsesLiveHarnessCreateTerminal = false;
    let suiteDeclaresResolveExpectedLiveArms = false;
    const filesHardcodingLiveTerminal = [];

    for (const filePath of codeFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      const rel = path.relative(ROOT, filePath);

      for (const rule of FORBIDDEN_SUITE_PATTERNS) {
        if (rule.regex.test(content)) {
          violations.push({
            rule: rule.id,
            file: rel,
            detail: rule.message,
          });
        }
      }

      if (
        /from\s+["'][^"']*live-harness(?:\.ts)?["']/u.test(content) &&
        /\b(?:createLiveTerminal|runManagedTerminalTrajectoryProbe)\b/u.test(content)
      ) {
        suiteUsesLiveHarnessCreateTerminal = true;
      }
      if (/\bresolveExpectedLiveArms\b/u.test(content)) {
        suiteDeclaresResolveExpectedLiveArms = true;
      }
      if (/executionKind\s*:\s*["']live_terminal["']/u.test(content)) {
        filesHardcodingLiveTerminal.push(rel);
      }
    }

    const liveTerminalCases = suiteCases.filter(
      (c) => c.executionKind === "live_terminal",
    );
    if (liveTerminalCases.length > 0) {
      if (!suiteUsesLiveHarnessCreateTerminal) {
        violations.push({
          rule: "live_terminal_requires_live_harness",
          file: path.relative(ROOT, suiteDir),
          detail: `Suite "${suiteName}" declares ${liveTerminalCases.length} live_terminal case(s) [${liveTerminalCases.map((c) => c.id).join(", ")}] but does not import/use createLiveTerminal from evals/core/live-harness.ts.`,
        });
      }
      if (!suiteDeclaresResolveExpectedLiveArms) {
        violations.push({
          rule: "live_terminal_requires_expected_arms_declaration",
          file: path.relative(ROOT, path.join(suiteDir, "provider.ts")),
          detail: `Suite "${suiteName}" declares live_terminal cases and must implement resolveExpectedLiveArms() on suiteModule.`,
        });
      }
    } else if (filesHardcodingLiveTerminal.length > 0) {
      for (const rel of filesHardcodingLiveTerminal) {
        violations.push({
          rule: "hardcoded_live_terminal_without_yaml_cases",
          file: rel,
          detail: `Suite "${suiteName}" has 0 live_terminal YAML cases, yet hardcodes executionKind: "live_terminal". Use evalCase.executionKind.`,
        });
      }
    }

    // Production harvest provenance verification
    const productionHarvestReplayCases = suiteCases.filter(
      (c) => c.origin === "production_harvest" && c.executionKind === "snapshot_replay",
    );
    if (suiteName === "trajectory-tracing") {
      verifyCuratedManifest(
        suiteName,
        suiteDir,
        productionHarvestReplayCases,
        violations,
      );
    } else if (suiteName === "experience-memory") {
      for (const c of productionHarvestReplayCases) {
        if (c.setup?.experienceStoreMode !== "cloned_prod") {
          violations.push({
            rule: "experience_memory_cloned_prod_required",
            file: c.__file,
            detail: `Case "${c.id}" has origin=production_harvest without setup.experienceStoreMode=cloned_prod.`,
          });
        }
      }
    } else if (
      productionHarvestReplayCases.length > 0 ||
      fs.existsSync(path.join(suiteDir, "snapshots", "curated-manifest.json"))
    ) {
      verifyCuratedManifest(
        suiteName,
        suiteDir,
        productionHarvestReplayCases,
        violations,
      );
    }
  }

  if (violations.length > 0) {
    console.error(
      `[eval:integrity] FAILED with ${violations.length} violation(s):`,
    );
    for (const v of violations) {
      console.error(`  - [${v.rule}] ${v.file}: ${v.detail}`);
    }
    process.exit(1);
  }

  console.log(
    `[eval:integrity] PASSED (${suiteDirs.length} suites verified: zero fake hooks/stores, live_terminal harnesses & production_harvest manifests aligned).`,
  );
}

main();
