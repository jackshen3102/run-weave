import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";
import * as ort from "onnxruntime-web/wasm";
import { EXPERIENCE_EMBEDDING_DIM } from "./embedding-model-manager";
import type {
  EmbeddingWorkerOptions,
  EmbeddingWorkerRequest,
  EmbeddingWorkerResponse,
} from "./embedding-protocol";
import { WordPieceTokenizer } from "./wordpiece-tokenizer";

const options = workerData as EmbeddingWorkerOptions;

let tokenizer: WordPieceTokenizer | undefined;
let session: ort.InferenceSession | undefined;
let initPromise: Promise<void> | undefined;
let inferenceChain: Promise<unknown> = Promise.resolve();

function resolveOrtWasmDirectory(): string {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const siblingDir = path.join(selfDir, "ort-wasm");
  if (existsSync(path.join(siblingDir, "ort-wasm-simd-threaded.wasm"))) {
    return siblingDir;
  }
  const req = createRequire(import.meta.url);
  return path.dirname(req.resolve("onnxruntime-web/ort-wasm-simd-threaded.wasm"));
}

async function ensureInitialized(): Promise<void> {
  if (session && tokenizer) return;
  initPromise ??= (async () => {
    const wasmDir = resolveOrtWasmDirectory();
    const wasmDirWithSep = wasmDir.endsWith(path.sep)
      ? wasmDir
      : `${wasmDir}${path.sep}`;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = pathToFileURL(wasmDirWithSep).href;

    const vocabText = readFileSync(options.vocabPath, "utf8");
    const loadedTokenizer = WordPieceTokenizer.fromVocabText(vocabText, 256);
    const modelBytes = readFileSync(options.modelOnnxPath);
    const loadedSession = await ort.InferenceSession.create(
      new Uint8Array(
        modelBytes.buffer,
        modelBytes.byteOffset,
        modelBytes.byteLength,
      ),
      { executionProviders: ["wasm"] },
    );

    // Warm WASM SIMD kernels once so first live query hits steady-state latency.
    const warm = loadedTokenizer.encode("warmup");
    await loadedSession.run({
      input_ids: new ort.Tensor("int64", warm.inputIds, [1, warm.seqLen]),
      attention_mask: new ort.Tensor("int64", warm.attentionMask, [
        1,
        warm.seqLen,
      ]),
      token_type_ids: new ort.Tensor("int64", warm.tokenTypeIds, [
        1,
        warm.seqLen,
      ]),
    });

    tokenizer = loadedTokenizer;
    session = loadedSession;
  })();
  await initPromise;
}

function enqueueInference<T>(fn: () => Promise<T>): Promise<T> {
  const next = inferenceChain.catch(() => undefined).then(fn);
  inferenceChain = next;
  return next;
}

async function embedSingleText(
  text: string,
  maxSeqLen?: number,
): Promise<Float32Array> {
  await ensureInitialized();
  return enqueueInference(async () => {
    const encoded = tokenizer!.encode(text, maxSeqLen);
    const outputs = await session!.run({
      input_ids: new ort.Tensor("int64", encoded.inputIds, [1, encoded.seqLen]),
      attention_mask: new ort.Tensor("int64", encoded.attentionMask, [
        1,
        encoded.seqLen,
      ]),
      token_type_ids: new ort.Tensor("int64", encoded.tokenTypeIds, [
        1,
        encoded.seqLen,
      ]),
    });
    const hidden = outputs.last_hidden_state;
    if (!hidden || !(hidden.data instanceof Float32Array)) {
      throw new Error("embedding_invalid_output_tensor");
    }
    const rawCls = hidden.data.subarray(0, EXPERIENCE_EMBEDDING_DIM);
    if (rawCls.length !== EXPERIENCE_EMBEDDING_DIM) {
      throw new Error(`embedding_dim_mismatch:${rawCls.length}`);
    }
    let sumSq = 0;
    for (let i = 0; i < EXPERIENCE_EMBEDDING_DIM; i++) {
      const v = rawCls[i]!;
      sumSq += v * v;
    }
    const invNorm = 1 / (Math.sqrt(sumSq) || 1e-12);
    const normalized = new Float32Array(EXPERIENCE_EMBEDDING_DIM);
    for (let i = 0; i < EXPERIENCE_EMBEDDING_DIM; i++) {
      normalized[i] = rawCls[i]! * invNorm;
    }
    return normalized;
  });
}

function yieldImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

parentPort?.on("message", (request: EmbeddingWorkerRequest) => {
  const reply = (payload: Omit<EmbeddingWorkerResponse, "id">) => {
    parentPort?.postMessage({ id: request.id, ...payload });
  };

  void (async () => {
    try {
      const cmd = request.command;
      if (cmd.op === "ready") {
        await ensureInitialized();
        reply({});
        return;
      }
      if (cmd.op === "embedQuery") {
        const vector = await embedSingleText(cmd.text, 96);
        reply({ vector });
        return;
      }
      if (cmd.op === "embedBatch") {
        await ensureInitialized();
        const vectors: Float32Array[] = [];
        for (let i = 0; i < cmd.texts.length; i++) {
          if (i > 0) await yieldImmediate();
          vectors.push(await embedSingleText(cmd.texts[i]!));
        }
        reply({ vectors });
        return;
      }
      if (cmd.op === "close") {
        reply({});
        parentPort?.close();
        return;
      }
    } catch (error) {
      reply({
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();
});
