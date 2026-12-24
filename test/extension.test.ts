// Wrapper tests against a local HTTP server that speaks the upstream MemKernel serve protocol.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piMemKernel, { formatRecall } from "../src/index";
import { MemKernelClient, projectId, serviceConfigFromEnv } from "../src/service";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface ToolDef {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
}

interface CommandDef {
  description: string;
  handler: (args: string, ctx: unknown) => Promise<void>;
}

function makeHarness() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, ToolDef>();
  const commands = new Map<string, CommandDef>();
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(def: ToolDef) {
      tools.set(def.name, def);
    },
    registerCommand(name: string, def: CommandDef) {
      commands.set(name, def);
    },
  } as unknown as ExtensionAPI;
  return {
    pi,
    handlers,
    tools,
    commands,
    ctx(cwd: string) {
      return { cwd, ui: { notify: () => undefined } };
    },
    async emit(event: string, payload: unknown, ctx: unknown) {
      const out: unknown[] = [];
      for (const h of handlers.get(event) ?? []) out.push(await h(payload, ctx));
      return out;
    },
  };
}

let server: ReturnType<typeof Bun.serve>;
let base = "";
const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
const token = "test-token";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/health") return Response.json({ status: "ok", service: "memkernel", projects: [] });
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("unauthorized", { status: 401 });
      const body = (await req.json()) as Record<string, unknown>;
      calls.push({ path: url.pathname, body });
      if (url.pathname === "/v1/recall") {
        return Response.json({
          items: [{ text: "staging 端口是 7443", src: "U", day: 1, superseded: false }],
          profile: ["staging 端口是 7443"],
          failing: false,
        });
      }
      if (url.pathname === "/v1/ingest/turn" || url.pathname === "/v1/ingest/report") return Response.json({ pending: 1 });
      if (url.pathname === "/v1/state") return Response.json({ items: 3, pressure: 0.01, pending: 0 });
      return Response.json({});
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

describe("serviceConfigFromEnv", () => {
  test("reads URL, port and clamps capacity", () => {
    const cfg = serviceConfigFromEnv({
      MEMKERNEL_URL: base,
      MEMKERNEL_DATA_DIR: "/tmp/pmk",
      MEMKERNEL_CAPACITY_KB: "99999",
    } as NodeJS.ProcessEnv);
    expect(cfg.url).toBe(base);
    expect(cfg.capacityKb).toBe(4096);
    expect(cfg.dataDir).toBe("/tmp/pmk");
  });

  test("projectId is stable per cwd and distinct across paths", () => {
    expect(projectId("/tmp/a_b")).toBe(projectId("/tmp/a_b"));
    expect(projectId("/tmp/a_b")).not.toBe(projectId("/tmp/a/b"));
    expect(projectId("/tmp/x")).toStartWith("pi-");
  });
});

describe("formatRecall", () => {
  test("renders empty and non-empty responses", () => {
    expect(formatRecall({ items: [], profile: [], failing: false })).toBe("");
    const text = formatRecall({ items: [{ text: "port 7443", src: "U" }], profile: [], failing: false });
    expect(text).toContain("<memkernel>");
    expect(text).toContain("[U] port 7443");
  });
});

describe("MemKernelClient", () => {
  test("connects, recalls and ingests through the upstream API", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pmk-data-"));
    await writeFile(join(dir, "token"), token, "utf8");
    const client = await MemKernelClient.connect({ ...serviceConfigFromEnv({} as NodeJS.ProcessEnv), url: base, dataDir: dir });
    const res = await client.recall("proj", "staging port");
    expect(res.items[0].text).toContain("7443");
    const pending = await client.ingestTurn("proj", "user text", "assistant text");
    expect(pending.pending).toBe(1);
    const state = await client.state("proj");
    expect(state.items).toBe(3);
  });
});

describe("extension wrapper hooks", () => {
  test("session_start connects and before_agent_start injects upstream recall", async () => {
    process.env.MEMKERNEL_URL = base;
    process.env.MEMKERNEL_DATA_DIR = await mkdtemp(join(tmpdir(), "pmk-data-"));
    await writeFile(join(process.env.MEMKERNEL_DATA_DIR, "token"), token, "utf8");
    process.env.MEMKERNEL_AUTOSTART = "0";
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    const ctx = h.ctx(cwd);
    await h.emit("session_start", { reason: "startup" }, ctx);
    const results = await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "which port does staging use?", systemPrompt: "" },
      ctx,
    );
    const message = results.find((r) => r && typeof r === "object" && "message" in r) as
      | { message?: { content?: string; display?: boolean } }
      | undefined;
    expect(message?.message?.content).toContain("7443");
    expect(message?.message?.display).toBe(false);
  });

  test("tools and hooks forward to upstream ingest and report", async () => {
    calls.length = 0;
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    const ctx = h.ctx(cwd);
    await h.emit("session_start", { reason: "startup" }, ctx);

    const remember = await h.tools.get("memkernel_remember")?.execute("c-1", { text: "staging 端口是 7443" }, undefined, undefined, ctx);
    expect(remember?.content[0].text).toContain("pending=1");
    const recall = await h.tools.get("memkernel_recall")?.execute("c-2", { query: "staging" }, undefined, undefined, ctx);
    expect(recall?.content[0].text).toContain("7443");
    const report = await h.tools.get("memkernel_report")?.execute("c-3", { text: "tool output", task: "bash" }, undefined, undefined, ctx);
    expect(report?.content[0].text).toContain("pending=1");

    await h.emit("before_agent_start", { messageType: "user", prompt: "remember something", systemPrompt: "" }, ctx);
    await h.emit("tool_result", { toolName: "bash", toolCallId: "x", input: {}, content: [{ type: "text", text: "ls ok" }], details: undefined, isError: false }, ctx);
    await h.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] }, ctx);

    const paths = calls.map((c) => c.path);
    expect(paths).toContain("/v1/ingest/turn");
    expect(paths).toContain("/v1/ingest/report");
    const turn = calls.filter((c) => c.path === "/v1/ingest/turn" && c.body.user === "remember something");
    expect(turn.length).toBe(1);
    const status = await h.tools.get("memkernel_status")?.execute("c-4", {}, undefined, undefined, ctx);
    expect(status?.content[0].text).toContain("memkernel upstream service");
  });

  test("the /memkernel command notifies status", async () => {
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    await h.emit("session_start", { reason: "startup" }, h.ctx(cwd));
    const notified: string[] = [];
    await h.commands.get("memkernel")?.handler("", { cwd, ui: { notify: (text: string) => notified.push(text) } });
    expect(notified[0]).toContain("memkernel");
  });
});
