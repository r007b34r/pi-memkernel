// Direct local storage by default; an explicitly configured HTTP service remains supported.

import { spawn, type ChildProcess } from "node:child_process";
import { LocalWorker } from "./worker.ts";
import { parseOptions, type Options } from "./options.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface ServiceConfig {
  localPython?: string;
  userDays: number;
  toolDays: number;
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
  date?: string;
  score?: number;
  superseded?: boolean;
}

export interface RecallResponse {
  items: RecallItem[];
  profile: string[];
  failing: boolean;
}

export function serviceConfigFromEnv(env: NodeJS.ProcessEnv = process.env, options: Options = parseOptions({})): ServiceConfig {
  const local = options.backend ? options.backend === "local" : !env.MEMKERNEL_URL && !env.MEMKERNEL_PORT && !env.MEMKERNEL_BIN;
  const windows = process.platform === "win32";
  const venv = join(homedir(), ".local", "share", "pi-memkernel", "venv", windows ? "Scripts" : "bin");
  const python = env.MEMKERNEL_PYTHON || join(venv, windows ? "python.exe" : "python");
  if (local && !isAbsolute(python)) throw new Error("MEMKERNEL_PYTHON must be an absolute path");
  const port = Number(env.MEMKERNEL_PORT ?? 8850);
  if (!local && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Invalid MEMKERNEL_PORT");
  const url = (env.MEMKERNEL_URL ?? `http://127.0.0.1:${Number.isFinite(port) ? port : 8850}`).replace(/\/+$/, "");
  const dataDir = resolve(
    (env.MEMKERNEL_DATA_DIR ?? env.PI_MEMKERNEL_DATA_DIR ?? join(homedir(), ".local", "share", "pi-memkernel", "data")).replace(
      /^~(?=$|\/)/,
      homedir(),
    ),
  );
  const bin = env.MEMKERNEL_BIN ?? join(venv, windows ? "memkernel.exe" : "memkernel");
  if (!local) {
    let endpoint: URL;
    try { endpoint = new URL(url); } catch { throw new Error("Invalid MEMKERNEL_URL"); }
    if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("MEMKERNEL_URL must be a local service endpoint without credentials");
    }
  }
  const capacityKb = Number(env.MEMKERNEL_CAPACITY_KB ?? 128);
  return {
    localPython: local ? python : undefined,
    userDays: options.userDays, toolDays: options.toolDays,
    url,
    port: Number.isFinite(port) ? port : 8850,
    dataDir,
    bin,
    autoStart: !local && env.MEMKERNEL_AUTOSTART !== "0" && (!env.MEMKERNEL_URL || env.MEMKERNEL_AUTOSTART === "1"),
    capacityKb: Number.isFinite(capacityKb) ? Math.min(4096, Math.max(32, Math.round(capacityKb))) : 128,
  };
}

/** Stable per-project key for the upstream service, one store per working directory. */
export function projectId(cwd: string, scope = ""): string {
  const resolved = resolve(cwd) + (scope ? "\0" + scope : "");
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
      signal: AbortSignal.timeout(1500), redirect: "error",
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
  try { await waitReady(cfg, 45000); }
  catch (err) { child.kill(); throw err; }
  return { config: cfg, startedChild: child };
}

export class MemKernelClient {
  private readonly cfg: ServiceConfig;
  private readonly token: string;
  private readonly worker?: LocalWorker;

  constructor(cfg: ServiceConfig, token: string) {
    this.cfg = cfg;
    this.token = token;
    if (cfg.localPython) this.worker = new LocalWorker(cfg.localPython, join(cfg.dataDir, "curated"), cfg.capacityKb ?? 128);
  }

  static async connect(cfg: ServiceConfig): Promise<MemKernelClient> {
    if (cfg.localPython) {
      if (!existsSync(cfg.localPython)) throw new Error("Python not found. Set MEMKERNEL_PYTHON to the interpreter with MemKernel installed.");
      return new MemKernelClient(cfg, "");
    }
    const token = await readToken(cfg.dataDir);
    if (!token) throw new Error(`memkernel token not found in ${cfg.dataDir}`);
    return new MemKernelClient(cfg, token);
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${this.cfg.url}${path}`, {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`memkernel ${path} returned ${res.status}`);
    return (await res.json()) as T;
  }

  async close() { await this.worker?.close(); }

  private local<T>(project: string, op: string, fields: Record<string, unknown> = {}): Promise<T> {
    if (!this.worker) throw new Error("Switch to local backend for migration");
    return this.worker.request({ project, op, ...fields });
  }

  async migrate(project: string, action: "check" | "apply" | "rollback", accept: (text: string) => boolean) {
    if (action === "rollback") return this.local<{rolledBack: true}>(project, "rollback");
    const info = await this.local<{total: number; digest: string; facts: string[]}>(project, "inspect");
    const facts = [...new Set(info.facts.filter(accept))];
    if (action === "check") return { total: info.total, eligible: facts.length, skipped: info.total - facts.length };
    return this.local<{imported: number; backup: string}>(project, "import", { digest: info.digest, facts });
  }

  async recall(project: string, query: string, maxItems = 8, userOnly = false): Promise<RecallResponse> {
    if (this.cfg.localPython) {
      if (!existsSync(join(this.cfg.dataDir, "curated", project + ".npz"))) return { items: [], profile: [], failing: false };
      return this.local(project, "recall", { query, max_items: maxItems, userOnly, userDays: this.cfg.userDays, toolDays: this.cfg.toolDays });
    }
    return this.post<RecallResponse>("/v1/recall", { project, query, max_items: maxItems });
  }

  async ingestTurn(project: string, user: string, assistant: string): Promise<{ pending: number }> {
    if (this.cfg.localPython) return this.local(project, "turn", { text: user });
    return this.post("/v1/ingest/turn", { project, user, assistant });
  }

  async ingestReport(project: string, task: string, text: string): Promise<{ pending: number }> {
    if (this.cfg.localPython) return this.local(project, "report", { text });
    return this.post("/v1/ingest/report", { project, task, text });
  }

  async state(project: string, items = false): Promise<Record<string, unknown>> {
    if (this.cfg.localPython) return this.local(project, "state");
    return this.post("/v1/state", { project, items });
  }

  async flush(project: string): Promise<Record<string, unknown>> {
    if (this.cfg.localPython) return { ok: true, pending: 0 };
    return this.post("/v1/flush", { project });
  }

  async health(): Promise<Record<string, unknown>> {
    if (this.cfg.localPython) return { status: existsSync(this.cfg.localPython) ? "ok" : "unavailable" };
    const res = await fetch(`${this.cfg.url}/v1/health`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(5000), redirect: "error",
    });
    if (!res.ok) throw new Error(`memkernel health returned ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }
}
