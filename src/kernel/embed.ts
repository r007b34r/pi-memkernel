// Embedding and reranking backends. A hashed character-trigram embedder needs no model; an
// OpenAI-compatible /v1/embeddings endpoint (llama.cpp, Ollama, OpenAI) provides real vectors.

export interface Embedder {
  dim: number;
  name: string;
  /** Returns one L2-normalized float vector per input text, or throws on a bad response. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

export interface EmbedderConfig {
  url?: string;
  model?: string;
  apiKey?: string;
  dim?: number;
  timeoutMs?: number;
}

export interface RerankerConfig {
  url?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
}

function hash32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Deterministic local embedder; no network, no model files. */
export class HashEmbedder implements Embedder {
  readonly dim: number;
  readonly name = "hash-trigram";

  constructor(dim = 64) {
    this.dim = dim;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => this.hashVector(text));
  }

  hashVector(text: string): Float32Array {
    const vec = new Float32Array(this.dim);
    const norm = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
    for (let i = 0; i + 3 <= norm.length; i++) {
      const gram = norm.slice(i, i + 3);
      const h = hash32(gram);
      vec[h % this.dim] += (h & 0x100) === 0 ? 1 : -1;
    }
    normalizeInto(vec);
    return vec;
  }
}

/** OpenAI-compatible embeddings endpoint, e.g. llama.cpp server or Ollama /v1. */
export class HttpEmbedder implements Embedder {
  readonly dim: number;
  readonly name: string;
  private readonly url: string;
  private readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;

  constructor(config: Required<Pick<EmbedderConfig, "url" | "model" | "dim">> & Pick<EmbedderConfig, "apiKey" | "timeoutMs">) {
    this.url = config.url.replace(/\/+$/, "");
    this.model = config.model;
    this.dim = config.dim;
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 20000;
    this.name = `http:${config.model}`;
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    const res = await fetch(`${this.url}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`embedding endpoint returned ${res.status}`);
    const payload = (await res.json()) as { data?: Array<{ embedding?: number[]; index?: number }> };
    if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
      throw new Error("embedding endpoint returned the wrong number of vectors");
    }
    return payload.data
      .slice()
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((row) => {
        const raw = row.embedding;
        if (!Array.isArray(raw) || raw.length === 0) throw new Error("embedding endpoint returned no vector");
        const vec = truncateNormalize(raw, this.dim);
        return vec;
      });
  }
}

/** Truncate to the configured Matryoshka dimension and L2-normalize. */
export function truncateNormalize(raw: number[], dim: number): Float32Array {
  if (raw.length < dim) throw new Error(`embedding has ${raw.length} dimensions, expected at least ${dim}`);
  const vec = new Float32Array(dim);
  for (let i = 0; i < dim; i++) vec[i] = raw[i];
  normalizeInto(vec);
  return vec;
}

function normalizeInto(vec: Float32Array): void {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const inv = sum > 0 ? 1 / Math.sqrt(sum) : 0;
  for (let i = 0; i < vec.length; i++) vec[i] *= inv;
}

/** int8 quantization used by index-zone slots: one byte per dimension. */
export function quantizeInt8(vec: Float32Array): Int8Array {
  const out = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = Math.max(-127, Math.min(127, Math.round(vec[i] * 127)));
  return out;
}

export function cosineInt8(a: Int8Array, b: Int8Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

export interface Reranker {
  name: string;
  rerank(query: string, documents: string[]): Promise<number[]>;
}

/** Cross-encoder reranker over an HTTP endpoint: TEI-style {results:[{index,score}]} or list of scores. */
export class HttpReranker implements Reranker {
  readonly name: string;
  private readonly url: string;
  private readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly timeoutMs: number;

  constructor(config: Required<Pick<RerankerConfig, "url" | "model">> & Pick<RerankerConfig, "apiKey" | "timeoutMs">) {
    this.url = config.url.replace(/\/+$/, "");
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.timeoutMs = config.timeoutMs ?? 20000;
    this.name = `http-rerank:${config.model}`;
  }

  async rerank(query: string, documents: string[]): Promise<number[]> {
    const res = await fetch(`${this.url}/rerank`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({ model: this.model, query, documents }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`rerank endpoint returned ${res.status}`);
    const payload = (await res.json()) as
      | { results?: Array<{ index?: number; score?: number; relevance_score?: number }> }
      | Array<{ index?: number; score?: number; relevance_score?: number }>;
    const rows = Array.isArray(payload) ? payload : payload.results;
    if (!Array.isArray(rows)) throw new Error("rerank endpoint returned no results");
    const scores = new Array<number>(documents.length).fill(0);
    for (const row of rows) {
      if (typeof row.index !== "number" || row.index < 0 || row.index >= documents.length) continue;
      const value = row.score ?? row.relevance_score;
      if (typeof value !== "number") continue;
      scores[row.index] = value;
    }
    return scores;
  }
}

export function createEmbedder(config: EmbedderConfig = {}): Embedder {
  if (config.url && config.model) {
    return new HttpEmbedder({
      url: config.url,
      model: config.model,
      dim: config.dim ?? 256,
      apiKey: config.apiKey,
      timeoutMs: config.timeoutMs,
    });
  }
  return new HashEmbedder(config.dim ?? 64);
}

export function createReranker(config: RerankerConfig = {}): Reranker | null {
  if (config.url && config.model) {
    return new HttpReranker({ url: config.url, model: config.model, apiKey: config.apiKey, timeoutMs: config.timeoutMs });
  }
  return null;
}
