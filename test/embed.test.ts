// Embedding/reranker backend tests against a real local HTTP server (no mocks).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HttpEmbedder, HttpReranker, createEmbedder, createReranker, quantizeInt8, truncateNormalize } from "../src/kernel/embed";

let server: ReturnType<typeof Bun.serve>;
let base = "";

function vectorFor(text: string): number[] {
  const out = new Array<number>(8).fill(0);
  for (let i = 0; i < text.length; i++) out[text.charCodeAt(i) % 8] += 1;
  return out;
}

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/embeddings") {
        const body = (await req.json()) as { input: string[] };
        return Response.json({
          data: body.input.map((text, index) => ({ index, embedding: vectorFor(text) })),
        });
      }
      if (url.pathname === "/v1/rerank") {
        const body = (await req.json()) as { documents: string[] };
        const results = body.documents
          .map((doc, index) => ({ index, relevance_score: doc.includes("port") ? 0.9 : 0.1 }))
          .sort((a, b) => b.relevance_score - a.relevance_score);
        return Response.json({ results });
      }
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}/v1`;
});

afterAll(() => {
  server.stop(true);
});

describe("HttpEmbedder", () => {
  test("posts to /embeddings, truncates to dim and normalizes", async () => {
    const embedder = createEmbedder({ url: base, model: "test-embed", dim: 4 });
    expect(embedder).toBeInstanceOf(HttpEmbedder);
    const [vec] = await embedder.embed(["abc"]);
    expect(vec.length).toBe(4);
    const norm = Math.sqrt([...vec].reduce((sum, v) => sum + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  test("two texts get different vectors", async () => {
    const embedder = new HttpEmbedder({ url: base, model: "test-embed", dim: 8 });
    const [a, b] = await embedder.embed(["alpha", "zzzz"]);
    expect(a[0]).not.toBe(b[0]);
  });

  test("non-2xx response throws", async () => {
    const embedder = new HttpEmbedder({ url: `${base}/missing`, model: "x", dim: 4 });
    await expect(embedder.embed(["abc"])).rejects.toThrow();
  });

  test("falls back to HashEmbedder when no endpoint is configured", async () => {
    const embedder = createEmbedder({ dim: 32 });
    expect(embedder.name).toBe("hash-trigram");
    const [vec] = await embedder.embed(["hello world"]);
    expect(vec.length).toBe(32);
  });
});

describe("HttpReranker", () => {
  test("places the matching document first by score", async () => {
    const reranker = createReranker({ url: base, model: "test-rerank" });
    expect(reranker).toBeInstanceOf(HttpReranker);
    const scores = await reranker?.rerank("which port", ["the port is 7443", "deploy script"]);
    expect(scores?.[0]).toBeGreaterThan(0.5);
    expect(scores?.[1]).toBeLessThan(0.5);
  });

  test("createReranker returns null without config", () => {
    expect(createReranker({})).toBeNull();
  });
});

describe("quantization helpers", () => {
  test("truncateNormalize rejects short vectors", () => {
    expect(() => truncateNormalize([1, 2, 3], 4)).toThrow();
  });

  test("quantizeInt8 stays within int8 bounds", () => {
    const q = quantizeInt8(new Float32Array([1, -1, 0.5]));
    expect(q[0]).toBe(127);
    expect(q[1]).toBe(-127);
    expect(q[2]).toBe(64);
  });
});
