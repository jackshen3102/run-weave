#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const CORE_SKILL_MAX_LINES = 240;
const CORE_SKILL_MAX_BYTES = 16_384;

const PLUGIN_PACKS = [
  { name: "toolkit", dir: "plugins/toolkit", enforceSizeBudget: true },
];

function extractFrontmatter(content) {
  const normalized = content.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) return null;
  const fm = match[1];
  const nameMatch = fm.match(/^name:\s*(.+)$/m);
  const name = nameMatch ? nameMatch[1].trim().replace(/^["']|["']$/g, "") : "";
  const lines = fm.split("\n");
  let description = "";
  for (let i = 0; i < lines.length; i += 1) {
    const descMatch = lines[i].match(/^description:\s*(.*)$/);
    if (!descMatch) continue;
    const inline = descMatch[1].trim();
    if (inline && !["|", ">", "|-", ">-"].includes(inline)) {
      description = inline.replace(/^["']|["']$/g, "");
    } else {
      const block = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        if (/^\s+/.test(lines[j])) block.push(lines[j].trim());
        else break;
      }
      description = block.join(" ");
    }
    break;
  }
  return { name, description };
}

function findNestedAgentsFiles(dirPath, relBase) {
  const hits = [];
  if (!existsSync(dirPath)) return hits;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    const rel = path.posix.join(relBase, entry.name);
    if (entry.isDirectory()) {
      hits.push(...findNestedAgentsFiles(full, rel));
    } else if (entry.isFile() && entry.name === "AGENTS.md") {
      hits.push(rel);
    }
  }
  return hits;
}

function main() {
  const errors = [];
  let totalSkills = 0;

  for (const pack of PLUGIN_PACKS) {
    const packAbs = path.join(REPO_ROOT, pack.dir);
    const skillsAbs = path.join(packAbs, "skills");
    const readmeAbs = path.join(packAbs, "README.md");

    if (!existsSync(skillsAbs)) {
      errors.push(`${pack.dir}/skills directory is missing`);
      continue;
    }

    // 1. Forbid pseudo-AGENTS.md inside skill folders (prevents 91KB upstream pollutions)
    for (const rogue of findNestedAgentsFiles(skillsAbs, `${pack.dir}/skills`)) {
      errors.push(
        `${rogue}: AGENTS.md inside skills/ pollutes repo AGENTS discovery; move reference docs into references/*.md`,
      );
    }

    const skillDirs = readdirSync(skillsAbs, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();

    totalSkills += skillDirs.length;
    const readmeText = existsSync(readmeAbs) ? readFileSync(readmeAbs, "utf8") : "";
    if (!readmeText) {
      errors.push(`${pack.dir}/README.md is missing`);
    }

    for (const skill of skillDirs) {
      const relSkillMd = `${pack.dir}/skills/${skill}/SKILL.md`;
      const absSkillMd = path.join(REPO_ROOT, relSkillMd);
      if (!existsSync(absSkillMd)) {
        errors.push(`${relSkillMd}: missing SKILL.md`);
        continue;
      }
      const raw = readFileSync(absSkillMd, "utf8").replace(/\r\n/g, "\n");
      const fm = extractFrontmatter(raw);
      if (!fm) {
        errors.push(`${relSkillMd}: missing YAML frontmatter (--- ... ---)`);
        continue;
      }
      if (fm.name !== skill) {
        errors.push(
          `${relSkillMd}: frontmatter name "${fm.name}" does not match directory "${skill}"`,
        );
      }
      if (!fm.description || fm.description.length < 10) {
        errors.push(`${relSkillMd}: frontmatter description is missing or too short`);
      }
      if (/\.\.\.$/.test(fm.description)) {
        errors.push(
          `${relSkillMd}: frontmatter description appears truncated ("...")`,
        );
      }
      if (pack.enforceSizeBudget) {
        const lineCount = raw.split("\n").length;
        const byteCount = Buffer.byteLength(raw, "utf8");
        if (lineCount > CORE_SKILL_MAX_LINES || byteCount > CORE_SKILL_MAX_BYTES) {
          errors.push(
            `${relSkillMd}: exceeds core progressive-disclosure budget (${lineCount}L / ${byteCount}B > ${CORE_SKILL_MAX_LINES}L / ${CORE_SKILL_MAX_BYTES}B); move detailed tables/examples to references/*.md`,
          );
        }
      }
      if (
        readmeText &&
        !readmeText.includes(`./skills/${skill}/SKILL.md`) &&
        !readmeText.includes(`\`${skill}\``)
      ) {
        errors.push(
          `${pack.dir}/README.md: missing index entry for skill "${skill}"`,
        );
      }
    }

    // Check for dangling README skill links
    if (readmeText) {
      const skillSet = new Set(skillDirs);
      for (const m of readmeText.matchAll(/\.\/skills\/([a-z0-9-]+)\/SKILL\.md/g)) {
        if (!skillSet.has(m[1])) {
          errors.push(
            `${pack.dir}/README.md: references non-existent skill "${m[1]}"`,
          );
        }
      }
    }
  }

  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`skills:check: error: ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `skills:check: pass (${totalSkills} skills across ${PLUGIN_PACKS.map((p) => p.name).join(" + ")}, 0 frontmatter/README/size/pseudo-AGENTS violations)`,
  );
}

main();
