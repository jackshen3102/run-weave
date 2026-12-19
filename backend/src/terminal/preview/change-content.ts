import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { TerminalPreviewContentSide } from "@runweave/shared/terminal/preview";
import { detectImageMimeType, IMAGE_PREVIEW_MAX_BYTES } from "./image-format";
import { isLikelyBinary, resolvePreviewPath, TerminalPreviewError } from "./paths";
import {
  hasPdfMagicSignature,
  PDF_HEADER_SCAN_BYTES,
  PDF_PREVIEW_MAX_BYTES,
} from "./pdf";

const exec = promisify(execFile);
const TEXT_LIMIT = 1024 * 1024;
const PDF_STREAM_CHUNK_BYTES = 64 * 1024;
const GIT_BLOB_STREAM_TIMEOUT_MS = 15_000;
const gitChildEnv = () => ({
  ...process.env,
  GIT_LITERAL_PATHSPECS: "1",
  GIT_OPTIONAL_LOCKS: "0",
});

export type ChangePdfSource =
  | {
      kind: "working";
      absolutePath: string;
      size: number;
      mtimeMs: number;
      ctimeMs: number;
    }
  | {
      kind: "git-blob";
      repoRoot: string;
      oid: string;
      size: number;
    };

export type ChangeContent = {
  side: TerminalPreviewContentSide;
  text: string;
  bytes?: Buffer;
  pdfSource?: ChangePdfSource;
};

async function inspectWorkingPdfHandle(handle: FileHandle): Promise<{
  totalRead: number;
  headerSample: Buffer;
  digest: string;
}> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(PDF_STREAM_CHUNK_BYTES);
  const header = Buffer.alloc(PDF_HEADER_SCAN_BYTES);
  let headerLength = 0;
  let totalRead = 0;
  while (totalRead <= PDF_PREVIEW_MAX_BYTES) {
    const toRead = Math.min(chunk.length, PDF_PREVIEW_MAX_BYTES + 1 - totalRead);
    const { bytesRead } = await handle.read(chunk, 0, toRead, totalRead);
    if (!bytesRead) break;
    const slice = chunk.subarray(0, bytesRead);
    hash.update(slice);
    if (headerLength < PDF_HEADER_SCAN_BYTES) {
      const copyLen = Math.min(PDF_HEADER_SCAN_BYTES - headerLength, bytesRead);
      slice.copy(header, headerLength, 0, copyLen);
      headerLength += copyLen;
    }
    totalRead += bytesRead;
  }
  return {
    totalRead,
    headerSample: header.subarray(0, headerLength),
    digest: hash.digest("hex"),
  };
}

async function inspectGitBlobPdf(
  repoRoot: string,
  oid: string,
  expectedSize: number,
): Promise<{ headerSample: Buffer; digest: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "blob", "--end-of-options", oid], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: gitChildEnv(),
    });
    const hash = createHash("sha256");
    const header = Buffer.alloc(Math.min(expectedSize, PDF_HEADER_SCAN_BYTES));
    let headerLength = 0;
    let totalRead = 0;
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        child.kill("SIGKILL");
        reject(err);
      } else {
        resolve({
          headerSample: header.subarray(0, headerLength),
          digest: hash.digest("hex"),
        });
      }
    };
    const timer = setTimeout(
      () => finish(new Error("Git PDF blob read timed out")),
      GIT_BLOB_STREAM_TIMEOUT_MS,
    );
    child.on("error", (err) => finish(err));
    child.stdout.on("data", (chunk: Buffer) => {
      totalRead += chunk.length;
      if (totalRead > PDF_PREVIEW_MAX_BYTES || totalRead > expectedSize) {
        finish(new Error("Git PDF blob exceeded expected size"));
        return;
      }
      hash.update(chunk);
      if (headerLength < header.length) {
        const copyLen = Math.min(header.length - headerLength, chunk.length);
        chunk.copy(header, headerLength, 0, copyLen);
        headerLength += copyLen;
      }
    });
    child.on("close", (code, signal) => {
      if (code !== 0 || signal !== null || totalRead !== expectedSize) {
        finish(new Error("Git PDF blob stream ended unexpectedly"));
        return;
      }
      finish();
    });
  });
}

export async function streamGitBlobToResponse(
  repoRoot: string,
  oid: string,
  expectedSize: number,
  res: NodeJS.WritableStream,
  signal?: AbortSignal,
): Promise<void> {
  const child = spawn("git", ["cat-file", "blob", "--end-of-options", oid], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: gitChildEnv(),
  });
  let totalWritten = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    totalWritten += chunk.length;
  });
  const onAbort = () => {
    child.kill("SIGTERM");
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const exitPromise = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, exitSignal) => {
      if (code === 0 && exitSignal === null && totalWritten === expectedSize) {
        resolve();
      } else {
        reject(new Error("Git PDF blob stream terminated abnormally"));
      }
    });
  });
  try {
    await Promise.all([pipeline(child.stdout, res), exitPromise]);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
}

export interface OpenedChangePdfStream {
  mimeType: "application/pdf";
  size: number;
  streamTo: (res: NodeJS.WritableStream, signal?: AbortSignal) => Promise<void>;
  close: () => Promise<void>;
}

export async function openChangePdfSource(
  source: ChangePdfSource,
): Promise<OpenedChangePdfStream> {
  if (source.kind === "git-blob") {
    return {
      mimeType: "application/pdf",
      size: source.size,
      streamTo: (res, signal) =>
        streamGitBlobToResponse(
          source.repoRoot,
          source.oid,
          source.size,
          res,
          signal,
        ),
      close: async () => undefined,
    };
  }
  const handle = await open(
    source.absolutePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new TerminalPreviewError("PDF changed; reload preview", 409);
    }
    throw error;
  });
  try {
    const stats = await handle.stat();
    if (
      !stats.isFile() ||
      stats.size !== source.size ||
      stats.mtimeMs !== source.mtimeMs ||
      stats.ctimeMs !== source.ctimeMs
    ) {
      throw new TerminalPreviewError("PDF changed; reload preview", 409);
    }
    return {
      mimeType: "application/pdf",
      size: stats.size,
      streamTo: async (res) => {
        await pipeline(
          handle.createReadStream({
            start: 0,
            end: stats.size - 1,
            autoClose: false,
          }),
          res,
        );
      },
      close: () => handle.close().catch(() => undefined),
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}
async function git(root: string, args: string[], maxBuffer = 1024 * 1024) {
  return (await exec("git", args, { cwd: root, encoding: "buffer", maxBuffer, timeout: 5000,
    env: gitChildEnv() })).stdout;
}

async function populateGitBlobPdfSide(
  side: TerminalPreviewContentSide,
  result: ChangeContent,
  repoRoot: string,
  oid: string,
  size: number,
): Promise<ChangeContent> {
  if (size > PDF_PREVIEW_MAX_BYTES) {
    side.contentKind = "pdf";
    side.state = "too-large";
    return result;
  }
  if (size <= 0) {
    side.contentKind = "binary";
    side.state = "unsupported";
    return result;
  }
  const inspected = await inspectGitBlobPdf(repoRoot, oid, size);
  if (!hasPdfMagicSignature(inspected.headerSample)) {
    side.contentKind = "binary";
    side.state = "unsupported";
    return result;
  }
  side.sizeBytes = size;
  side.version = inspected.digest;
  side.contentKind = "pdf";
  side.mimeType = "application/pdf";
  side.state = "ready";
  result.pdfSource = { kind: "git-blob", repoRoot, oid, size };
  return result;
}

/** Read only bounded regular-file bytes. Git objects never pass through UTF-8 decoding first. */
export async function readChangeContent(options: {
  projectPath: string; repoRoot: string; repoPath: string;
  filePath: string; source: TerminalPreviewContentSide["source"];
  treeOid?: string | null;
}): Promise<ChangeContent> {
  const { projectPath, repoRoot, repoPath, filePath, source, treeOid } = options;
  const side: TerminalPreviewContentSide = { source, path: filePath, state: "read-failed" };
  const result: ChangeContent = { side, text: "" };
  const isPdfCandidate = path.extname(filePath).toLowerCase() === ".pdf";
  try {
    let bytes: Buffer;
    if (source === "working") {
      const resolved = await resolvePreviewPath(projectPath, filePath);
      // Do not follow a final symlink; parent path confinement is checked above.
      if (resolved.relativePath !== filePath) { side.state = "unsupported"; return result; }
      let handle;
      try { handle = await open(resolved.absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { side.state = "missing"; return result; }
        throw error;
      }
      try {
        const stats = await handle.stat();
        side.sizeBytes = stats.size;
        if (!stats.isFile()) { side.state = "unsupported"; return result; }
        if (isPdfCandidate) {
          if (stats.size > PDF_PREVIEW_MAX_BYTES) {
            side.contentKind = "pdf";
            side.state = "too-large";
            return result;
          }
          if (stats.size <= 0) {
            side.contentKind = "binary";
            side.state = "unsupported";
            return result;
          }
          const inspected = await inspectWorkingPdfHandle(handle);
          if (inspected.totalRead > PDF_PREVIEW_MAX_BYTES) {
            side.contentKind = "pdf";
            side.state = "too-large";
            return result;
          }
          const after = await handle.stat();
          if (
            after.size !== stats.size ||
            after.mtimeMs !== stats.mtimeMs ||
            after.ctimeMs !== stats.ctimeMs ||
            inspected.totalRead !== stats.size
          ) {
            return result;
          }
          if (!hasPdfMagicSignature(inspected.headerSample)) {
            side.contentKind = "binary";
            side.state = "unsupported";
            return result;
          }
          side.sizeBytes = inspected.totalRead;
          side.version = inspected.digest;
          side.contentKind = "pdf";
          side.mimeType = "application/pdf";
          side.state = "ready";
          result.pdfSource = {
            kind: "working",
            absolutePath: resolved.absolutePath,
            size: stats.size,
            mtimeMs: stats.mtimeMs,
            ctimeMs: stats.ctimeMs,
          };
          return result;
        }
        if (stats.size > IMAGE_PREVIEW_MAX_BYTES) { side.state = "too-large"; return result; }
        const buffer = Buffer.alloc(IMAGE_PREVIEW_MAX_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
          const read = await handle.read(buffer, length, buffer.length - length, length);
          if (!read.bytesRead) break;
          length += read.bytesRead;
        }
        if (length > IMAGE_PREVIEW_MAX_BYTES) { side.state = "too-large"; return result; }
        const after = await handle.stat();
        if (after.size !== stats.size || after.mtimeMs !== stats.mtimeMs || after.ctimeMs !== stats.ctimeMs) return result;
        bytes = buffer.subarray(0, length);
      } finally { await handle.close(); }
    } else if (source === "index") {
      const listing = (await git(repoRoot, ["ls-files", "--stage", "-z", "--", repoPath])).toString("utf8").split("\0").filter(Boolean);
      if (!listing.length) { side.state = "missing"; return result; }
      if (listing.length !== 1) { side.state = "unsupported"; return result; }
      const record = listing[0]!;
      const separator = record.indexOf("\t");
      const header = record.slice(0, separator);
      const listedPath = record.slice(separator + 1);
      const fields = header.split(" ");
      if (listedPath !== repoPath || !["100644", "100755"].includes(fields[0] ?? "")
        || fields[2] !== "0") { side.state = "unsupported"; return result; }
      const oid = fields[1];
      if (!oid || !/^[a-f0-9]{40,64}$/.test(oid)) return result;
      const size = Number((await git(repoRoot, ["cat-file", "-s", "--end-of-options", oid])).toString());
      side.sizeBytes = size;
      if (isPdfCandidate) {
        return await populateGitBlobPdfSide(side, result, repoRoot, oid, size);
      }
      if (size > IMAGE_PREVIEW_MAX_BYTES) { side.state = "too-large"; return result; }
      bytes = await git(repoRoot, ["cat-file", "blob", "--end-of-options", oid], IMAGE_PREVIEW_MAX_BYTES + 1);
    } else {
      if (treeOid === null) {
        side.state = "missing";
        return result;
      }
      let targetTree = "HEAD";
      if (source === "head") {
        try { await git(repoRoot, ["rev-parse", "--verify", "--quiet", "HEAD"]); }
        catch (error) {
          if ((error as { code?: number }).code === 1) { side.state = "missing"; return result; }
          throw error;
        }
      } else {
        if (!treeOid || !/^[a-f0-9]{40,64}$/.test(treeOid)) return result;
        targetTree = treeOid;
      }
      const listing = (await git(repoRoot, ["ls-tree", "-z", "--end-of-options", targetTree, "--", repoPath])).toString("utf8").split("\0").filter(Boolean);
      if (!listing.length) { side.state = "missing"; return result; }
      if (listing.length !== 1) { side.state = "unsupported"; return result; }
      const record = listing[0]!;
      const separator = record.indexOf("\t");
      const header = record.slice(0, separator);
      const listedPath = record.slice(separator + 1);
      const fields = header.split(" ");
      if (listedPath !== repoPath || !["100644", "100755"].includes(fields[0] ?? "")) {
        side.state = "unsupported"; return result;
      }
      const oid = fields[2];
      if (!oid || !/^[a-f0-9]{40,64}$/.test(oid)) return result;
      const size = Number((await git(repoRoot, ["cat-file", "-s", "--end-of-options", oid])).toString());
      side.sizeBytes = size;
      if (isPdfCandidate) {
        return await populateGitBlobPdfSide(side, result, repoRoot, oid, size);
      }
      if (size > IMAGE_PREVIEW_MAX_BYTES) { side.state = "too-large"; return result; }
      bytes = await git(repoRoot, ["cat-file", "blob", "--end-of-options", oid], IMAGE_PREVIEW_MAX_BYTES + 1);
    }
    side.sizeBytes = bytes.length;
    side.version = createHash("sha256").update(bytes).digest("hex");
    const mime = detectImageMimeType(bytes, filePath);
    const isImage = mime && mime !== "image/svg+xml";
    let binary = isLikelyBinary(bytes) || bytes.subarray(0, 5).toString("ascii") === "%PDF-";
    if (!isImage && !binary) {
      try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { binary = true; }
    }
    side.contentKind = isImage ? "image" : binary ? "binary" : "text";
    if (mime) side.mimeType = mime;
    if (side.contentKind === "text" && bytes.length > TEXT_LIMIT) { side.state = "too-large"; return result; }
    // Extensions alone cannot turn arbitrary binary files into supported images.
    if (side.contentKind === "binary") { side.state = "unsupported"; return result; }
    if (!mime && /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(path.basename(filePath))) {
      side.contentKind = "binary"; side.state = "unsupported"; return result;
    }
    side.state = "ready";
    result.bytes = bytes;
    if (side.contentKind === "text") result.text = bytes.toString("utf8");
    return result;
  } catch (error) {
    if (error instanceof TerminalPreviewError && error.statusCode === 403) throw error;
    return result;
  }
}
