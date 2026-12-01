import {
  appendFile,
  open,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  TERMINAL_COMPACTED_SCROLLBACK_BYTES,
  TERMINAL_LIVE_SCROLLBACK_BYTES,
  TERMINAL_PERSISTED_SCROLLBACK_BYTES,
} from "@runweave/shared/terminal-limits";
import type {
  AppendTerminalSessionScrollbackParams,
  UpdateTerminalSessionScrollbackParams,
} from "./store";
import { getLiveTerminalScrollback } from "../scrollback/live-scrollback";
import { LowDbStoreBase } from "./lowdb-store-base";

const LIVE_SCROLLBACK_READ_BYTES = TERMINAL_LIVE_SCROLLBACK_BYTES + 4;
const UTF8_BOUNDARY_READ_BYTES = 3;

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

export class LowDbScrollbackStore extends LowDbStoreBase {
  private scrollbackDirReady = false;
  private readonly scrollbackFileSizes = new Map<string, number>();

  async readSessionScrollback(terminalSessionId: string): Promise<string> {
    return this.readScrollbackFile(terminalSessionId);
  }

  async readSessionLiveScrollback(terminalSessionId: string): Promise<string> {
    return this.readLiveScrollbackFile(terminalSessionId);
  }

  async updateSessionScrollback(
    params: UpdateTerminalSessionScrollbackParams,
  ): Promise<void> {
    await this.enqueueScrollbackWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      await this.writeScrollbackFile(
        params.terminalSessionId,
        params.scrollback,
      );
    });
  }

  async appendSessionScrollback(
    params: AppendTerminalSessionScrollbackParams,
  ): Promise<void> {
    if (!params.chunk) {
      return;
    }

    await this.enqueueScrollbackWrite(async () => {
      const database = this.getDatabase();
      const session = database.data.sessions.find(
        (candidate) => candidate.id === params.terminalSessionId,
      );
      if (!session) {
        return;
      }

      await this.appendScrollbackFile(params.terminalSessionId, params.chunk);
    });
  }

  private resolveScrollbackFile(terminalSessionId: string): string {
    return path.join(
      this.scrollbackDir,
      `${encodeURIComponent(terminalSessionId)}.log`,
    );
  }

  private async readScrollbackFile(terminalSessionId: string): Promise<string> {
    try {
      return await readFile(
        this.resolveScrollbackFile(terminalSessionId),
        "utf8",
      );
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return "";
      }
      throw error;
    }
  }

  private async readLiveScrollbackFile(
    terminalSessionId: string,
  ): Promise<string> {
    const scrollbackFile = this.resolveScrollbackFile(terminalSessionId);
    try {
      const stats = await stat(scrollbackFile);
      if (stats.size <= 0) {
        return "";
      }

      const bytesToRead = Math.min(stats.size, LIVE_SCROLLBACK_READ_BYTES);
      const file = await open(scrollbackFile, "r");
      try {
        const buffer = Buffer.alloc(bytesToRead);
        const { bytesRead } = await file.read(
          buffer,
          0,
          bytesToRead,
          stats.size - bytesToRead,
        );
        let tail = buffer.toString("utf8", 0, bytesRead);
        if (stats.size > bytesToRead) {
          const firstLineBreak = tail.indexOf("\n");
          if (firstLineBreak >= 0 && firstLineBreak < tail.length - 1) {
            tail = tail.slice(firstLineBreak + 1);
          }
        }
        return getLiveTerminalScrollback(tail);
      } finally {
        await file.close();
      }
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return "";
      }
      throw error;
    }
  }

  private async ensureScrollbackDir(): Promise<void> {
    if (this.scrollbackDirReady) {
      return;
    }
    await mkdir(this.scrollbackDir, { recursive: true });
    this.scrollbackDirReady = true;
  }

  protected async writeScrollbackFile(
    terminalSessionId: string,
    scrollback: string,
  ): Promise<void> {
    await this.ensureScrollbackDir();
    await writeFile(
      this.resolveScrollbackFile(terminalSessionId),
      scrollback,
      "utf8",
    );
    this.scrollbackFileSizes.set(
      terminalSessionId,
      Buffer.byteLength(scrollback, "utf8"),
    );
  }

  private async appendScrollbackFile(
    terminalSessionId: string,
    chunk: string,
  ): Promise<void> {
    await this.ensureScrollbackDir();
    const scrollbackFile = this.resolveScrollbackFile(terminalSessionId);
    const appendChunk = () => appendFile(scrollbackFile, chunk, "utf8");
    try {
      await appendChunk();
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        this.scrollbackDirReady = false;
        this.scrollbackFileSizes.delete(terminalSessionId);
        await this.ensureScrollbackDir();
        await appendChunk();
      } else {
        throw error;
      }
    }

    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    let estimatedSize = this.scrollbackFileSizes.get(terminalSessionId);
    if (estimatedSize === undefined) {
      const stats = await stat(scrollbackFile);
      estimatedSize = stats.size;
      this.scrollbackFileSizes.set(terminalSessionId, estimatedSize);
    } else {
      estimatedSize += chunkBytes;
      this.scrollbackFileSizes.set(terminalSessionId, estimatedSize);
    }
    if (estimatedSize <= TERMINAL_PERSISTED_SCROLLBACK_BYTES) {
      return;
    }

    const stats = await stat(scrollbackFile);
    if (stats.size <= TERMINAL_PERSISTED_SCROLLBACK_BYTES) {
      this.scrollbackFileSizes.set(terminalSessionId, stats.size);
      return;
    }

    const bytesToRead = Math.min(
      stats.size,
      TERMINAL_COMPACTED_SCROLLBACK_BYTES + UTF8_BOUNDARY_READ_BYTES,
    );
    const file = await open(scrollbackFile, "r");
    let compactedScrollback: Buffer;
    try {
      const tail = Buffer.allocUnsafe(bytesToRead);
      const { bytesRead } = await file.read(
        tail,
        0,
        bytesToRead,
        stats.size - bytesToRead,
      );
      let start = Math.max(0, bytesRead - TERMINAL_COMPACTED_SCROLLBACK_BYTES);
      while (start < bytesRead && isUtf8ContinuationByte(tail[start] ?? 0)) {
        start += 1;
      }
      compactedScrollback = tail.subarray(start, bytesRead);
    } finally {
      await file.close();
    }
    await writeFile(scrollbackFile, compactedScrollback);
    this.scrollbackFileSizes.set(
      terminalSessionId,
      compactedScrollback.byteLength,
    );
  }

  protected async deleteScrollbackFile(
    terminalSessionId: string,
  ): Promise<void> {
    this.scrollbackFileSizes.delete(terminalSessionId);
    await rm(this.resolveScrollbackFile(terminalSessionId), { force: true });
  }
}
