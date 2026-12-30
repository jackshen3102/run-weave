#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const vendorRoot = fileURLToPath(new URL("./vendor/antigravity-hakimi/", import.meta.url));
const loadVendorModule = createRequire(import.meta.url);
const upstreamCli = loadVendorModule(path.join(vendorRoot, "scripts", "cli-unlock.js"));
const region = loadVendorModule(path.join(
  vendorRoot,
  "payload",
  "dist",
  "meter-region-unlock.js",
));

const FALLBACK_FUNC_SUFFIX = "authclient.checkFreeTierEligibility";
const FREE_TIER_WORD = 0x6569742d65657266n;

function decodeBneTarget(word, instrOffset) {
  if (((word & 0xff00001f) >>> 0) !== 0x54000001) return null;
  let imm19 = (word >>> 5) & 0x7ffff;
  if (imm19 & 0x40000) imm19 -= 0x80000;
  return instrOffset + imm19 * 4;
}

function decodeUnconditionalBranchTarget(word, instrOffset) {
  if (((word & 0xfc000000) >>> 0) !== 0x14000000) return null;
  let imm26 = word & 0x03ffffff;
  if (imm26 & 0x02000000) imm26 -= 0x04000000;
  return instrOffset + imm26 * 4;
}

function decodeMoveWide(word) {
  const kind = word & 0x7f800000;
  if (kind !== 0x52800000 && kind !== 0x72800000) return null;
  return {
    kind: kind === 0x52800000 ? "movz" : "movk",
    register: word & 0x1f,
    shift: ((word >>> 21) & 0x3) * 16,
    immediate: (word >>> 5) & 0xffff,
  };
}

function findFreeTierWord(buf, start, end) {
  for (let offset = start; offset <= end - 16; offset += 4) {
    const first = decodeMoveWide(buf.readUInt32LE(offset));
    if (!first || first.kind !== "movz" || first.shift !== 0) continue;
    let value = BigInt(first.immediate);
    let valid = true;
    for (let index = 1; index < 4; index += 1) {
      const next = decodeMoveWide(buf.readUInt32LE(offset + index * 4));
      if (
        !next ||
        next.kind !== "movk" ||
        next.register !== first.register ||
        next.shift !== index * 16
      ) {
        valid = false;
        break;
      }
      value |= BigInt(next.immediate) << BigInt(next.shift);
    }
    if (valid && value === FREE_TIER_WORD) return offset;
  }
  return null;
}

function analyzeEligibilityHelper(buf, fnStart, fnEnd, fnName) {
  const candidates = [];
  for (let cmpOffset = fnStart; cmpOffset <= fnEnd - 24; cmpOffset += 4) {
    if (((buf.readUInt32LE(cmpOffset) & 0x7ffffc1f) >>> 0) !== 0x7100241f)
      continue;

    const branchOffset = cmpOffset + 4;
    const branchWord = buf.readUInt32LE(branchOffset);
    const bneTarget = decodeBneTarget(branchWord, branchOffset);
    const branchTarget =
      bneTarget ?? decodeUnconditionalBranchTarget(branchWord, branchOffset);
    if (
      branchTarget === null ||
      branchTarget < fnStart ||
      branchTarget >= cmpOffset
    )
      continue;

    const freeTierOffset = findFreeTierWord(
      buf,
      cmpOffset + 8,
      Math.min(fnEnd, cmpOffset + 0x40),
    );
    if (freeTierOffset === null) continue;

    let hasTailCheck = false;
    for (
      let offset = freeTierOffset + 16;
      offset <= Math.min(fnEnd - 8, freeTierOffset + 0x40);
      offset += 4
    ) {
      const nextBranch = decodeBneTarget(buf.readUInt32LE(offset + 4), offset + 4);
      if (nextBranch !== branchTarget) continue;
      for (
        let tail = offset + 8;
        tail <= Math.min(fnEnd - 4, offset + 0x18);
        tail += 4
      ) {
        if (((buf.readUInt32LE(tail) & 0x7ffffc1f) >>> 0) !== 0x7101c81f)
          continue;
        if (decodeBneTarget(buf.readUInt32LE(tail + 4), tail + 4) === branchTarget) {
          hasTailCheck = true;
          break;
        }
      }
      if (hasTailCheck) break;
    }
    if (hasTailCheck) {
      candidates.push({
        cmpOffset,
        branchOffset,
        branchTarget,
        branchWord,
        status: bneTarget === null ? "patched" : "unpatched",
      });
    }
  }

  if (candidates.length !== 1) {
    return {
      ok: false,
      status: candidates.length > 1 ? "ambiguous" : "pattern_missing",
      code: candidates.length > 1 ? "AMBIGUOUS_MATCH" : "PATTERN_NOT_FOUND",
      fnName,
      fnStart,
      fnEnd,
      error:
        candidates.length > 1
          ? `在 ${fnName} 中命中 ${candidates.length} 处候选分支，为安全起见停止处理`
          : `在 ${fnName} 中未找到 free-tier 地区限制分支，新版反重力可能已移除或重构该逻辑`,
    };
  }

  const hit = candidates[0];
  const branchDistance = (hit.branchTarget - hit.branchOffset) / 4;
  if (
    !Number.isInteger(branchDistance) ||
    branchDistance < -(1 << 25) ||
    branchDistance >= 1 << 25
  ) {
    return {
      ok: false,
      status: "out_of_range",
      code: "BRANCH_OUT_OF_RANGE",
      fnName,
      error: "地区解锁跳转分支距离超出 ARM64 b 指令范围",
    };
  }

  return {
    ok: true,
    arch: "arm64",
    status: hit.status,
    fnName,
    fnStart,
    fnEnd,
    cmpOffset: hit.cmpOffset,
    branchOffset: hit.branchOffset,
    relOffsetInFn: hit.cmpOffset - fnStart,
    targetOffset: hit.branchTarget,
    currentWord: hit.branchWord >>> 0,
    patchedWord: (0x14000000 | (branchDistance & 0x03ffffff)) >>> 0,
    allowedTiersCount: 0,
    hasFreeTieConst: true,
  };
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function analyzeFallback(binaryPath) {
  const detected = upstreamCli.detectAgyCliBinary({ binaryPath });
  if (!detected.found || !detected.realPath) return null;
  const buffer = fs.readFileSync(detected.realPath);
  if (buffer.readUInt32LE(0) !== 0xfeedfacf) return null;

  const macho = region.parseMachOTextSection(buffer);
  const fn = region.findGoFunction(
    buffer,
    macho.textOff,
    FALLBACK_FUNC_SUFFIX,
  );
  if (!fn.name) return null;
  const fnStart = Math.max(macho.textOff, fn.fnStart);
  const fnEnd = Math.min(buffer.length, fn.fnEnd);
  const result = analyzeEligibilityHelper(buffer, fnStart, fnEnd, fn.name);
  return {
    ...result,
    sha256: sha256(buffer),
    uuid: macho.uuid,
    binaryPath: detected.binaryPath,
    realPath: detected.realPath,
    format: "Mach-O",
    arch: "arm64",
  };
}

function analyze(binaryPath) {
  const upstream = upstreamCli.analyzeAgyCli(binaryPath, { binaryPath });
  const fallback = analyzeFallback(binaryPath);
  if (!fallback) return upstream;
  return {
    ...upstream,
    status: fallback.status,
    reason: fallback.error,
    regionUnlock: fallback,
  };
}

function atomicWrite(binaryPath, buffer) {
  const stat = fs.statSync(binaryPath);
  const temporary = `${binaryPath}.runweave_compat_${process.pid}`;
  fs.writeFileSync(temporary, buffer);
  fs.chmodSync(temporary, stat.mode & 0o777);
  fs.renameSync(temporary, binaryPath);
}

function applyFallback(binaryPath, pre) {
  const buffer = Buffer.from(fs.readFileSync(pre.realPath));
  if (buffer.readUInt32LE(pre.regionUnlock.branchOffset) !== pre.regionUnlock.currentWord)
    return { ok: false, code: "REGION_SITE_CHANGED", error: "CLI 地区分支与分析结果不一致，停止处理" };

  const backupDir = path.join(
    os.homedir(),
    ".runweave",
    "agy-guard",
    "state",
    "backups",
    "cli-unlock",
  );
  fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(
    backupDir,
    `agy_${pre.regionUnlock.sha256.slice(0, 12)}.orig`,
  );
  if (!fs.existsSync(backupPath)) fs.copyFileSync(pre.realPath, backupPath);

  buffer.writeUInt32LE(pre.regionUnlock.patchedWord >>> 0, pre.regionUnlock.branchOffset);
  atomicWrite(pre.realPath, buffer);
  const codesign = "/usr/bin/codesign";
  execFileSync(codesign, [
    "--force",
    "--sign",
    "-",
    "--options",
    "runtime",
    pre.realPath,
  ]);
  execFileSync(codesign, ["--verify", "--strict", pre.realPath]);

  const after = analyze(pre.realPath);
  if (!after.regionUnlock?.ok || after.regionUnlock.status !== "patched") {
    return { ok: false, code: "REGION_VERIFY_FAILED", error: "CLI 地区补丁校验失败，停止处理" };
  }
  return {
    ok: true,
    found: true,
    format: "Mach-O",
    arch: "arm64",
    targetPath: pre.realPath,
    binaryPath: pre.binaryPath,
    changed: true,
    alreadyPatched: false,
    signed: true,
    backupPath,
    patchedHooks: [pre.regionUnlock.fnName],
    beforeSha256: pre.regionUnlock.sha256,
    afterSha256: after.regionUnlock.sha256,
    analysis: after,
    message: `已完成 agy CLI (Mach-O arm64) 地区解锁 (${pre.regionUnlock.fnName})`,
  };
}

function parseArgs(argv) {
  const options = { binary: null, json: false, action: "analyze" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--analyze") options.action = "analyze";
    else if (arg === "--apply") options.action = "apply";
    else if (arg === "--json") options.json = true;
    else if (arg === "--binary") options.binary = argv[++index];
    else if (!arg.startsWith("--") && !options.binary) options.binary = arg;
    else throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options.binary) throw new Error("缺少 --binary <path>");
  const pre = analyze(options.binary);
  const result =
    options.action === "apply" &&
    pre.format === "Mach-O" &&
    pre.arch === "arm64" &&
    pre.regionUnlock?.fnName?.endsWith(".checkFreeTierEligibility") &&
    pre.regionUnlock.status === "unpatched"
      ? applyFallback(options.binary, pre)
      : options.action === "apply"
        ? upstreamCli.applyAgyCliUnlock({ binaryPath: options.binary })
        : pre;
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else console.log(result.message || result.error || result.status);
  process.exitCode = result.ok === false ? 1 : 0;
}

main();
