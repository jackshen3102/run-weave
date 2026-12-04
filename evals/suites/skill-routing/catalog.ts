import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface SkillCatalogEntry {
  name: string;
  description: string;
  frontmatterBytes: number;
  bodyLines: number;
  skillPath: string;
}

export interface SkillCatalogSnapshot {
  repoRoot: string;
  skills: SkillCatalogEntry[];
  skillCount: number;
  rootAgentsRoutingSection: string;
  rootAgentsBytes: number;
  startupFrontmatterBytes: number;
  estimatedStartupTokens: number;
  skillCatalogSha256: string;
}

function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.25 + other * 0.25));
}

function extractFrontmatterDescription(frontmatter: string): string {
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const match = line.match(/^description:\s*(.*)$/);
    if (!match) continue;
    const inline = match[1]!.trim();
    if (inline === ">" || inline === ">-" || inline === "|" || inline === "|-") {
      const parts: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j]!;
        if (/^[a-zA-Z0-9_-]+:/.test(next)) break;
        if (next.trim()) parts.push(next.trim());
      }
      return parts.join(" ");
    }
    const collected = [inline.replace(/^["']|["']$/g, "")];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]!;
      if (/^[a-zA-Z0-9_-]+:/.test(next)) break;
      if (/^\s+/.test(next) && next.trim()) {
        collected.push(next.trim().replace(/["']$/, ""));
      } else {
        break;
      }
    }
    return collected.filter(Boolean).join(" ").trim();
  }
  return "";
}

function extractAgentsRoutingSection(agentsMd: string): string {
  const start = agentsMd.indexOf("## 操作路由");
  if (start < 0) return agentsMd.slice(0, 3000);
  const rest = agentsMd.slice(start);
  const nextSection = rest.indexOf("\n## ", 4);
  return (nextSection > 0 ? rest.slice(0, nextSection) : rest).trim();
}

export function loadSkillCatalogSnapshot(
  repoRoot: string,
  options?: { includeOps?: boolean },
): SkillCatalogSnapshot {
  void options;
  const skillDirs = [path.join(repoRoot, "plugins", "toolkit", "skills")];
  const agentsPath = path.join(repoRoot, "AGENTS.md");
  const agentsContent = fs.existsSync(agentsPath)
    ? fs.readFileSync(agentsPath, "utf8")
    : "";
  const rootAgentsRoutingSection = extractAgentsRoutingSection(agentsContent);
  const rootAgentsBytes = Buffer.byteLength(agentsContent, "utf8");

  const skills: SkillCatalogEntry[] = [];
  let startupFrontmatterBytes = 0;
  let renderedListForTokens = "";

  const discovered: Array<{ name: string; skillPath: string }> = [];
  for (const skillsDir of skillDirs) {
    if (!fs.existsSync(skillsDir)) continue;
    for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillPath = path.join(skillsDir, entry.name, "SKILL.md");
      if (fs.existsSync(skillPath)) {
        discovered.push({ name: entry.name, skillPath });
      }
    }
  }
  discovered.sort((a, b) => a.name.localeCompare(b.name));

  for (const { name, skillPath } of discovered) {
    const content = fs.readFileSync(skillPath, "utf8");
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const fmRaw = fmMatch ? fmMatch[0] : "";
    const fmBody = fmMatch ? fmMatch[1]! : "";
    const fmBytes = Buffer.byteLength(fmRaw, "utf8");
    const description = extractFrontmatterDescription(fmBody);
    startupFrontmatterBytes += fmBytes;
    renderedListForTokens += `- ${name}: ${description}\n`;
    skills.push({
      name,
      description,
      frontmatterBytes: fmBytes,
      bodyLines: content.split(/\r?\n/).length,
      skillPath: path.relative(repoRoot, skillPath),
    });
  }

  const canonical = JSON.stringify({
    rootAgentsRoutingSection,
    skills: skills.map((s) => ({ name: s.name, description: s.description })),
  });
  const skillCatalogSha256 = crypto
    .createHash("sha256")
    .update(canonical)
    .digest("hex");

  return {
    repoRoot,
    skills,
    skillCount: skills.length,
    rootAgentsRoutingSection,
    rootAgentsBytes,
    startupFrontmatterBytes,
    estimatedStartupTokens: estimateTokens(renderedListForTokens),
    skillCatalogSha256,
  };
}

export function renderSkillRoutingPrompt(
  snapshot: SkillCatalogSnapshot,
  userQuery: string,
): string {
  const skillList = snapshot.skills
    .map((s) => `- ${s.name}: ${s.description}`)
    .join("\n");

  return [
    "You are evaluating first-turn skill routing for the Runweave coding agent.",
    "Given the repository routing rules and the installed toolkit skill catalog below, decide which skill(s) (if any) MUST be loaded for the user's request.",
    "",
    "Strict rules:",
    "1. Select ONLY skill names that appear verbatim in the Installed Skills list below.",
    "2. If a skill's description or AGENTS.md says it is ONLY for explicit invocation (e.g. '仅当用户显式点名/显式指定'), NEVER select it unless the user explicitly names it.",
    "3. If the user request is a simple code question, small localized edit, or needs no specialized workflow skill, return an empty array [].",
    "4. Prefer the single most accurate canonical skill; only return multiple skills if the prompt clearly requires a multi-skill workflow.",
    "5. Output ONLY valid JSON with no markdown prose outside JSON:",
    '{"selectedSkills": ["skill-name"], "rationale": "one short sentence"}',
    "",
    "=== Repository AGENTS.md Routing Rules ===",
    snapshot.rootAgentsRoutingSection,
    "",
    `=== Installed Skills (${snapshot.skillCount}) ===`,
    skillList,
    "",
    "=== User Request ===",
    userQuery,
  ].join("\n");
}

export function parseRoutingJsonResponse(
  rawText: string,
  validSkillNames: ReadonlySet<string>,
): {
  valid: boolean;
  selectedSkills: string[];
  unknownSkills: string[];
  rationale: string;
  parseError?: string;
} {
  const fenced = rawText.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? rawText.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  const slice = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
  try {
    const parsed = JSON.parse(slice) as {
      selectedSkills?: unknown;
      rationale?: unknown;
    };
    if (!Array.isArray(parsed.selectedSkills)) {
      return {
        valid: false,
        selectedSkills: [],
        unknownSkills: [],
        rationale: "",
        parseError: "selectedSkills must be an array",
      };
    }
    const normalized: string[] = [];
    const unknown: string[] = [];
    for (const item of parsed.selectedSkills) {
      if (typeof item !== "string") continue;
      const cleaned = item.trim().replace(/^\$toolkit(?:-ops)?:/, "");
      if (!cleaned) continue;
      if (validSkillNames.has(cleaned)) {
        if (!normalized.includes(cleaned)) normalized.push(cleaned);
      } else {
        unknown.push(cleaned);
      }
    }
    return {
      valid: unknown.length === 0,
      selectedSkills: normalized,
      unknownSkills: unknown,
      rationale: typeof parsed.rationale === "string" ? parsed.rationale.trim() : "",
      ...(unknown.length > 0 ? { parseError: `Unknown skill(s): ${unknown.join(", ")}` } : {}),
    };
  } catch (err) {
    return {
      valid: false,
      selectedSkills: [],
      unknownSkills: [],
      rationale: "",
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

const SKILL_MD_PATH_RE = /skills\/([a-z0-9-]+)\/SKILL\.md/gi;
const SKILL_TOOL_JSON_RE = /"skill"\s*:\s*"(?:toolkit(?:-ops)?:)?([a-z0-9-]+)"/gi;
const SKILL_TOOL_CALL_RE = /\bSkill\(\s*(?:toolkit(?:-ops)?:)?([a-z0-9-]+)\s*\)/g;

function collectSkillPathsFromText(
  text: string,
  validSkillNames: ReadonlySet<string>,
  found: Set<string>,
): void {
  for (const match of text.matchAll(SKILL_MD_PATH_RE)) {
    const name = match[1]?.trim();
    if (name && validSkillNames.has(name)) found.add(name);
  }
}

function collectFromStructuredEvent(
  event: Record<string, unknown>,
  validSkillNames: ReadonlySet<string>,
  found: Set<string>,
): void {
  // Codex `exec --json`: inspect command/path arguments ONLY (never `aggregated_output` or `agent_message.text`).
  const item =
    event.item && typeof event.item === "object"
      ? (event.item as Record<string, unknown>)
      : null;
  if (item) {
    const itemType = String(item.type ?? "");
    if (itemType === "command_execution" && typeof item.command === "string") {
      collectSkillPathsFromText(item.command, validSkillNames, found);
      return;
    }
    if (itemType === "mcp_tool_call" || itemType === "tool_call" || itemType === "file_read") {
      const argText = JSON.stringify({
        path: item.path,
        file_path: item.file_path,
        arguments: item.arguments,
        input: item.input,
      });
      collectSkillPathsFromText(argText, validSkillNames, found);
      return;
    }
    return;
  }

  // Claude / AGY JSONL tool_use / function_call events: inspect tool inputs ONLY (never tool results or prose).
  const msg =
    event.message && typeof event.message === "object"
      ? (event.message as Record<string, unknown>)
      : null;
  const content = msg?.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p.type !== "tool_use") continue;
      const inp = p.input && typeof p.input === "object" ? (p.input as Record<string, unknown>) : {};
      if (p.name === "Skill" && typeof inp.skill === "string") {
        const cleaned = inp.skill.trim().replace(/^toolkit(?:-ops)?:/, "");
        if (validSkillNames.has(cleaned)) found.add(cleaned);
      }
      collectSkillPathsFromText(JSON.stringify(inp), validSkillNames, found);
    }
    return;
  }

  if (event.type === "tool_use" || event.type === "tool_call" || event.toolName || event.functionCall) {
    const argText = JSON.stringify(
      event.input ?? event.args ?? event.arguments ?? event.functionCall ?? {},
    );
    collectSkillPathsFromText(argText, validSkillNames, found);
    for (const m of argText.matchAll(SKILL_TOOL_JSON_RE)) {
      const name = m[1]?.trim();
      if (name && validSkillNames.has(name)) found.add(name);
    }
  }
}

/**
 * Parse actually loaded skill names from host tool-call traces across Codex, Claude Code, and AGY.
 * Never counts prose mentions (`$toolkit:<name>`) or file outputs (e.g. `cat AGENTS.md`) as loaded skills.
 */
export function parseObservedHostSkills(
  rawText: string,
  validSkillNames: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  const lines = rawText.split(/\r?\n/);
  let parsedJsonEvents = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        parsedJsonEvents += 1;
        collectFromStructuredEvent(obj as Record<string, unknown>, validSkillNames, found);
      }
    } catch {
      // Not a JSON event line.
    }
  }

  // If structured NDJSON events were present (e.g. `codex exec --json`), rely strictly on tool events.
  if (parsedJsonEvents > 0) {
    return Array.from(found).sort();
  }

  // Plain-text fallback: match ONLY explicit SKILL.md path reads or explicit Skill(...) tool calls
  // (never bare `$toolkit:<name>` which appears in AGENTS.md rules and assistant prose).
  for (const line of lines) {
    // Ignore Markdown doc links like `[name](../../plugins/toolkit/skills/foo/SKILL.md)` from cat README/AGENTS.
    if (/\]\([^)]*skills\/[a-z0-9-]+\/SKILL\.md/i.test(line)) continue;
    collectSkillPathsFromText(line, validSkillNames, found);
    for (const m of line.matchAll(SKILL_TOOL_JSON_RE)) {
      const name = m[1]?.trim();
      if (name && validSkillNames.has(name)) found.add(name);
    }
    for (const m of line.matchAll(SKILL_TOOL_CALL_RE)) {
      const name = m[1]?.trim();
      if (name && validSkillNames.has(name)) found.add(name);
    }
  }
  return Array.from(found).sort();
}
