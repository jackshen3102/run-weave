import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { logger } from "../logging/index";

export const EXPERIENCE_EMBEDDING_MODEL_ID = "bge-small-zh-v1.5-q8-v1";
export const EXPERIENCE_EMBEDDING_DIM = 512;
export const BGE_ZH_QUERY_PREFIX = "为这个句子生成表示以用于检索相关文章：";

const MODEL_CACHE_SUBDIR = "bge-small-zh-v1.5-q8";
const PINNED_HF_REPO = "Xenova/bge-small-zh-v1.5";
const PINNED_HF_REVISION = "75c43b069aac4d136ba6bc1122f995fedcfd2781";
const HF_PRIMARY_ORIGIN = "https://huggingface.co";
const HF_MIRROR_ORIGIN = "https://hf-mirror.com";

const CONNECT_TIMEOUT_MS = 5_000;
const TRANSFER_TIMEOUT_MS = 90_000;
const DOWNLOAD_COOLDOWN_MS = 10 * 60_000;

interface ModelArtifactSpec {
  fileName: "model_quantized.onnx" | "vocab.txt";
  remoteRelativePath: string;
  expectedBytes: number;
  expectedSha256: string;
}

export const BGE_MODEL_ARTIFACTS: readonly ModelArtifactSpec[] = [
  {
    fileName: "model_quantized.onnx",
    remoteRelativePath: "onnx/model_quantized.onnx",
    expectedBytes: 24_010_842,
    expectedSha256:
      "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
  },
  {
    fileName: "vocab.txt",
    remoteRelativePath: "vocab.txt",
    expectedBytes: 109_540,
    expectedSha256:
      "45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c",
  },
];

export interface ResolvedEmbeddingModelAssets {
  modelDir: string;
  modelOnnxPath: string;
  vocabPath: string;
}

function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function downloadArtifactWithFallback(
  spec: ModelArtifactSpec,
  targetPath: string,
  parentSignal: AbortSignal,
): Promise<void> {
  const origins = [HF_PRIMARY_ORIGIN, HF_MIRROR_ORIGIN];
  let lastError: unknown;
  for (const origin of origins) {
    if (parentSignal.aborted) {
      throw new Error("embedding_model_download_aborted");
    }
    const url = `${origin}/${PINNED_HF_REPO}/resolve/${PINNED_HF_REVISION}/${spec.remoteRelativePath}`;
    try {
      await downloadSingleUrlAtomic(url, spec, targetPath, parentSignal);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError ?? "embedding_model_download_failed"));
}

async function downloadSingleUrlAtomic(
  url: string,
  spec: ModelArtifactSpec,
  targetPath: string,
  parentSignal: AbortSignal,
): Promise<void> {
  const tempPath = `${targetPath}.part.${process.pid}.${Date.now()}`;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  const connectTimer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS);
  const transferTimer = setTimeout(
    () => controller.abort(),
    TRANSFER_TIMEOUT_MS,
  );

  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(connectTimer);
    if (!response.ok || !response.body) {
      throw new Error(`http_${response.status}`);
    }

    const hash = createHash("sha256");
    let receivedBytes = 0;
    const nodeStream = Readable.fromWeb(
      response.body as unknown as WebReadableStream<Uint8Array>,
    );
    nodeStream.on("data", (chunk: Buffer) => {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > spec.expectedBytes) {
        controller.abort();
      } else {
        hash.update(chunk);
      }
    });

    const out = createWriteStream(tempPath, { mode: 0o600 });
    await pipeline(nodeStream, out, { signal: controller.signal });

    if (receivedBytes !== spec.expectedBytes) {
      throw new Error(
        `size_mismatch:${spec.fileName}:expected=${spec.expectedBytes}:got=${receivedBytes}`,
      );
    }
    const actualSha = hash.digest("hex");
    if (actualSha !== spec.expectedSha256) {
      throw new Error(`sha256_mismatch:${spec.fileName}:${actualSha}`);
    }

    chmodSync(tempPath, 0o600);
    renameSync(tempPath, targetPath);
    chmodSync(targetPath, 0o600);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(transferTimer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

export class ExperienceEmbeddingModelManager {
  private readonly verifiedSignatures = new Map<string, string>();
  private inflightEnsure?: Promise<ResolvedEmbeddingModelAssets | null>;
  private cooldownUntilMs = 0;

  constructor(private readonly experienceHome: string) {}

  resolveModelDirectory(): { modelDir: string; allowDownload: boolean } {
    const explicitDir = process.env.RUNWEAVE_EXPERIENCE_MODEL_DIR?.trim();
    if (explicitDir) {
      return {
        modelDir: path.resolve(explicitDir),
        allowDownload: false,
      };
    }
    return {
      modelDir: path.join(this.experienceHome, "_models", MODEL_CACHE_SUBDIR),
      allowDownload: true,
    };
  }

  /** Fast local-only verification without initiating network requests or blocking the event loop. */
  async verifyLocalAssets(): Promise<ResolvedEmbeddingModelAssets | null> {
    const { modelDir } = this.resolveModelDirectory();
    for (const spec of BGE_MODEL_ARTIFACTS) {
      const fullPath = path.join(modelDir, spec.fileName);
      if (!existsSync(fullPath)) return null;
      try {
        const st = statSync(fullPath);
        if (!st.isFile() || st.size !== spec.expectedBytes) return null;
        const sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
        if (this.verifiedSignatures.get(fullPath) === sig) {
          continue;
        }
        if ((await computeFileSha256(fullPath)) !== spec.expectedSha256) {
          this.verifiedSignatures.delete(fullPath);
          return null;
        }
        this.verifiedSignatures.set(fullPath, sig);
      } catch {
        return null;
      }
    }
    return {
      modelDir,
      modelOnnxPath: path.join(modelDir, "model_quantized.onnx"),
      vocabPath: path.join(modelDir, "vocab.txt"),
    };
  }

  async ensureAssets(
    signal: AbortSignal,
  ): Promise<ResolvedEmbeddingModelAssets | null> {
    const local = await this.verifyLocalAssets();
    if (local) return local;

    const { modelDir, allowDownload } = this.resolveModelDirectory();
    if (!allowDownload || signal.aborted) {
      return null;
    }
    if (Date.now() < this.cooldownUntilMs) {
      return null;
    }
    if (this.inflightEnsure) {
      return this.inflightEnsure;
    }

    const task = this.downloadMissingAssets(modelDir, signal).finally(() => {
      if (this.inflightEnsure === task) {
        this.inflightEnsure = undefined;
      }
    });
    this.inflightEnsure = task;
    return task;
  }

  private async downloadMissingAssets(
    modelDir: string,
    signal: AbortSignal,
  ): Promise<ResolvedEmbeddingModelAssets | null> {
    try {
      mkdirSync(modelDir, { recursive: true, mode: 0o700 });
      chmodSync(modelDir, 0o700);
      for (const spec of BGE_MODEL_ARTIFACTS) {
        const targetPath = path.join(modelDir, spec.fileName);
        let valid = false;
        if (existsSync(targetPath)) {
          try {
            const st = statSync(targetPath);
            valid =
              st.isFile() &&
              st.size === spec.expectedBytes &&
              (await computeFileSha256(targetPath)) === spec.expectedSha256;
          } catch {
            valid = false;
          }
        }
        if (!valid) {
          await downloadArtifactWithFallback(spec, targetPath, signal);
        }
      }
      const verified = await this.verifyLocalAssets();
      if (verified) {
        this.cooldownUntilMs = 0;
      }
      return verified;
    } catch (error) {
      if (!signal.aborted) {
        this.cooldownUntilMs = Date.now() + DOWNLOAD_COOLDOWN_MS;
        logger.info("experience.embedding.model_unavailable", {
          modelId: EXPERIENCE_EMBEDDING_MODEL_ID,
          cooldownMinutes: DOWNLOAD_COOLDOWN_MS / 60_000,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    }
  }
}
