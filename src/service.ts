// Client for the upstream MemKernel local HTTP service (`memkernel serve`). The Pi extension
// wraps this service instead of reimplementing the kernel.

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ServiceConfig {
  url: string;
  port: number;
  dataDir: string;
  bin: string;
  autoStart: boolean;
  capacityKb?: number;
}

export interface ServiceHandle {
  config: ServiceConfig;
  startedChild: ChildProcess | null;
}

export interface RecallItem {
  text: string;
  src: string;
  day?: number;
  superseded?: boolean;
}

export interface RecallResponse {
  items: RecallItem[];
  profile: string[];
  failing: boolean;
}

export function serviceConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ServiceConfig {
  const port = Number(env.MEMKERNEL_PORT ?? 8850);
  const url = (env.MEMKERNEL_URL ?? `http://127.0.0.1:${Number.isFinite(port) ? port : 8850}`).replace(/\/+$/, "");
  const dataDir = resolve(
    (env.MEMKERNEL_DATA_DIR ?? env.PI_MEMKERNEL_DATA_DIR ?? join(homedir(), ".local", "share", "pi-memkernel", "data")).replace(
      /^~(?=$|\/)/,
      homedir(),
    ),
  );
  const bin = env.MEMKERNEL_BIN ?? join(homedir(), ".local", "share", "pi-memkernel", "venv", "bin", "memkernel");
  const capacityKb = Number(env.MEMKERNEL_CAPACITY_KB ?? 128);
  return {
    url,
    port: Number.isFinite(port) ? port : 8850,
    dataDir,
    bin,
    autoStart: env.MEMKERNEL_AUTOSTART !== "0",
    capacityKb: Number.isFinite(capacityKb) ? Math.min(4096, Math.max(32, Math.round(capacityKb))) : 128,
  };
}

/** Stable per-project key for the upstream service, one store per working directory. */
export function projectId(cwd: string): string {
  const resolved = resolve(cwd);
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 16);
  return `pi-${hash}`;
}

async function readToken(dataDir: string): Promise<string | null> {
  try {
    const token = (await readFile(join(dataDir, "token"), "utf8")).trim();
    return token || null;
  } catch {
    return null;
  }
}

async function healthy(url: string, token: string | null): Promise<boolean> {
  try {
    const res = await fetch(`${url}/v1/health`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function waitReady(cfg: ServiceConfig, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const token = await readToken(cfg.dataDir);
    if (token && (await healthy(cfg.url, token))) return token;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`memkernel serve did not become ready at ${cfg.url}`);
}

/** Connect to a running `memkernel serve`; start it when missing and autoStart is enabled. */
export async function ensureService(cfg: ServiceConfig): Promise<ServiceHandle> {
  const token = await readToken(cfg.dataDir);
  if (token && (await healthy(cfg.url, token))) return { config: cfg, startedChild: null };
  if (!cfg.autoStart) throw new Error(`memkernel serve is not reachable at ${cfg.url}`);
  if (!existsSync(cfg.bin)) throw new Error(`memkernel binary not found: ${cfg.bin}`);

  const child = spawn(
    cfg.bin,
    ["serve", "--port", String(cfg.port), "--data-dir", cfg.dataDir, "--capacity-kb", String(cfg.capacityKb ?? 128)],
    { stdio: "ignore", env: process.env },
  );
  child.once("error", () => undefined);
  await waitReady(cfg, 45000);
  return { config: cfg, startedChild: child };
}

export class MemKernelClient {
  private readonly cfg: ServiceConfig;
  private token: string;

  constructor(cfg: ServiceConfig, token: string) {
    this.cfg = cfg;
    this.token = token;
  }

  static async connect(cfg: ServiceConfig): Promise<MemKernelClient> {
    const token = await readToken(cfg.dataDir);
    if (!token) throw new Error(`memkernel token not found in ${cfg.dataDir}`);
    return new MemKernelClient(cfg, token);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.cfg.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`memkernel ${path} returned ${res.status}`);
    return (await res.json()) as T;
  }

  async recall(project: string, query: string, maxItems = 8): Promise<RecallResponse> {
    return this.post<RecallResponse>("/v1/recall", { project, query, max_items: maxItems });
  }

  async ingestTurn(project: string, user: string, assistant: string): Promise<{ pending: number }> {
    return this.post("/v1/ingest/turn", { project, user, assistant });
  }

  async ingestReport(project: string, task: string, text: string): Promise<{ pending: number }> {
    return this.post("/v1/ingest/report", { project, task, text });
  }

  async state(project: string, items = false): Promise<Record<string, unknown>> {
    return this.post("/v1/state", { project, items });
  }

  async flush(project: string): Promise<Record<string, unknown>> {
    return this.post("/v1/flush", { project });
  }

  async health(): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.cfg.url}/v1/health`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`memkernel health returned ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }
}
