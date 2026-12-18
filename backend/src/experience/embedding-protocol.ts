export interface EmbeddingWorkerOptions {
  modelOnnxPath: string;
  vocabPath: string;
}

export type EmbeddingWorkerCommand =
  | { op: "ready" }
  | { op: "embedQuery"; text: string }
  | { op: "embedBatch"; texts: string[] }
  | { op: "close" };

export interface EmbeddingWorkerRequest {
  id: number;
  command: EmbeddingWorkerCommand;
}

export interface EmbeddingWorkerResponse {
  id: number;
  vector?: Float32Array;
  vectors?: Float32Array[];
  error?: string;
}
