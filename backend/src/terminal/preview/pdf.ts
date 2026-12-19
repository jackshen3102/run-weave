import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { resolvePreviewPath, TerminalPreviewError } from "./paths";

export const PDF_PREVIEW_MAX_BYTES = 50 * 1024 * 1024;
export const PDF_HEADER_SCAN_BYTES = 1024;
const PDF_MAGIC_SIGNATURE = Buffer.from("%PDF-", "ascii");

export function hasPdfMagicSignature(sample: Buffer): boolean {
  return sample.includes(PDF_MAGIC_SIGNATURE);
}

/** Open one validated file descriptor for streaming; never buffer the full PDF in Node memory. */
export async function openPreviewPdf(
  projectPath: string | null | undefined,
  requestedPath: string,
) {
  const resolved = await resolvePreviewPath(projectPath, requestedPath, {
    allowAbsoluteOutsideProject: true,
  });
  if (path.extname(resolved.absolutePath).toLowerCase() !== ".pdf") {
    throw new TerminalPreviewError("Unsupported PDF format", 415);
  }
  const handle = await open(
    resolved.absolutePath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EISDIR") {
      throw new TerminalPreviewError(
        "Only regular PDF files can be previewed",
        400,
      );
    }
    throw new TerminalPreviewError("PDF file not found", 404);
  });
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new TerminalPreviewError(
        "Only regular PDF files can be previewed",
        400,
      );
    }
    if (stats.size <= 0) {
      throw new TerminalPreviewError("Empty file is not a valid PDF", 415);
    }
    if (stats.size > PDF_PREVIEW_MAX_BYTES) {
      throw new TerminalPreviewError(
        "PDF file exceeds 50 MiB preview limit",
        413,
      );
    }
    const headerLength = Math.min(stats.size, PDF_HEADER_SCAN_BYTES);
    const header = Buffer.alloc(headerLength);
    let offset = 0;
    while (offset < headerLength) {
      const { bytesRead } = await handle.read(
        header,
        offset,
        headerLength - offset,
        offset,
      );
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const sample = header.subarray(0, offset);
    if (!hasPdfMagicSignature(sample)) {
      throw new TerminalPreviewError("File is not a valid PDF document", 415);
    }
    return {
      handle,
      absolutePath: resolved.absolutePath,
      mimeType: "application/pdf" as const,
      size: stats.size,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}
