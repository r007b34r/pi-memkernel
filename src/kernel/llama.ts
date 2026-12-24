// Local llama.cpp model management: find the Qwen3 GGUF files, start llama-server children on
// free loopback ports, wait for /health, and stop them on session shutdown.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface LocalModelPaths {
  embedModel: string;
  rerankModel: string;
  binary: string;
}

export interface LocalServers {
  embedUrl: string;
  rerankUrl: string;
  stop(): void;
}

const EMBED_NAMES = ["qwen3-embedding-0.6b-q8_0.gguf", "Qwen3-Embedding-0.6B-Q8_0.gguf"];
const RERANK_NAMES = ["qwen3-reranker-0.6b-q8_0.gguf", "Qwen3-Reranker-0.6B-Q8_0.gguf"];

export function modelDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  if (env.PI_MEMKERNEL_MODEL_DIR) dirs.push(resolve(env.PI_MEMKERNEL_MODEL_DIR));
  if (env.MEMKERNEL_MODEL_DIR) dirs.push(resolve(env.MEMKERNEL_MODEL_DIR));
  dirs.push(join(homedir(), ".cache", "memkernel", "models"));
  dirs.push(join(homedir(), "models", "memkernel"));
  dirs.push(join(process.cwd(), "data", "models"));
  return dirs;
}

export function findLocalModels(env: NodeJS.ProcessEnv = process.env): LocalModelPaths | null {
  const binary = env.PI_MEMKERNEL_LLAMA_SERVER ?? "llama-server";
  for (const dir of modelDirs(env)) {
    const embed = EMBED_NAMES.map((n) => join(dir, n)).find((p) => existsSync(p));
    const rerank = RERANK_NAMES.map((n) => join(dir, n)).find((p) => existsSync(p));
    if (embed && rerank) return { embedModel: embed, rerankModel: rerank, binary };
  }
  return null;
}

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

async function waitHealth(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // server still starting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`llama-server on port ${port} did not become healthy`);
}

async function startOne(
  binary: string,
  model: string,
  mode: "--embeddings" | "--reranking",
  alias: string,
): Promise<{ port: number; child: ChildProcess }> {
  const port = await freePort();
  const child = spawn(
    binary,
    ["-m", model, mode, "--host", "127.0.0.1", "--port", String(port), "-c", "4096", "-a", alias, "-ngl", "99"],
    { stdio: "ignore" },
  );
  child.once("error", () => undefined);
  await waitHealth(port, 30000);
  return { port, child };
}

export async function startLocalServers(paths: LocalModelPaths): Promise<LocalServers> {
  const embed = await startOne(paths.binary, paths.embedModel, "--embeddings", "qwen3-embedding-0.6b");
  const rerank = await startOne(paths.binary, paths.rerankModel, "--reranking", "qwen3-reranker-0.6b");
  return {
    embedUrl: `http://127.0.0.1:${embed.port}/v1`,
    rerankUrl: `http://127.0.0.1:${rerank.port}/v1`,
    stop() {
      embed.child.kill("SIGTERM");
      rerank.child.kill("SIGTERM");
    },
  };
}
