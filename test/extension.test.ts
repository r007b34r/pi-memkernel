// Wrapper tests against a local HTTP server that speaks the upstream MemKernel serve protocol.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piMemKernel, { formatRecall, install } from "../src/index";
import { MemKernelClient, projectId, serviceConfigFromEnv } from "../src/service";
import { parseOptions } from "../src/options";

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
  test("rejects ambiguous settings instead of silently enabling capture", () => {
    expect(parseOptions({}).policy).toBe("curated");
    for (const value of [{ policy: "auto" }, { recall: { minScore: 2 } }, { retention: { userDays: 0 } },
      { privacy: { captureAssistant: "false" } }, { retention: { typo: 3 } }, { backend: "local", policy: "automatic" }]) {
      expect(() => parseOptions(value)).toThrow();
    }
  });

  test("an explicit local backend wins over old service environment settings", () => {
    const cfg = serviceConfigFromEnv({ MEMKERNEL_URL: base, MEMKERNEL_PYTHON: process.execPath } as NodeJS.ProcessEnv, parseOptions({backend:"local"}));
    expect(cfg.localPython).toBe(process.execPath);
  });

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
  test("drops credentials, stale, duplicate, low-score and non-user records", () => {
    const user = { src: "U", score: 0.95, text: "端口:7443" };
    const items = [user, { ...user, text: "端口：7443。" }, { ...user, text: "password=example" },
      { ...user, superseded: true, text: "old" }, { ...user, text: "weak", score: 0.2 },
      { ...user, src: "T", text: "logs" }, { ...user, src: "A", text: "assistant" }];
    const text = formatRecall({ items, profile: [], failing: false }, "端口");
    expect(text.split("\n").filter(l => l.startsWith("-"))).toEqual(["- [U] 端口:7443"]);
    expect(text).not.toContain("password");
  });
  test("renders empty and non-empty responses", () => {
    expect(formatRecall({ items: [], profile: [], failing: false })).toBe("");
    const text = formatRecall({ items: [{ text: "port 7443", src: "U" }], profile: [], failing: false }, "port");
    expect(text).toContain("<memkernel>");
    expect(text).toContain("[U] port 7443");
  });
});

describe("MemKernelClient", () => {
  test("connects, recalls and ingests through the upstream API", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pmk-data-"));
    await writeFile(join(dir, "token"), token, "utf8");
    const client = await MemKernelClient.connect(serviceConfigFromEnv({ MEMKERNEL_URL: base, MEMKERNEL_DATA_DIR: dir } as NodeJS.ProcessEnv));
    const res = await client.recall("proj", "staging port");
    expect(res.items[0].text).toContain("7443");
    const pending = await client.ingestTurn("proj", "user text", "assistant text");
    expect(pending.pending).toBe(1);
    const state = await client.state("proj");
    expect(state.items).toBe(3);
  });
});

describe("extension wrapper hooks", () => {
  beforeAll(async () => {
    process.env.PI_CODING_AGENT_DIR = await mkdtemp(join(tmpdir(), "pmk-agent-"));
    process.env.MEMKERNEL_URL = base;
    process.env.MEMKERNEL_DATA_DIR = await mkdtemp(join(tmpdir(), "pmk-data-"));
    await writeFile(join(process.env.MEMKERNEL_DATA_DIR, "token"), token, "utf8");
    process.env.MEMKERNEL_AUTOSTART = "0";
  });

  test("manual mode never auto-queries or captures, even after switching scope", async () => {
    const h = makeHarness();
    install(h.pi, parseOptions({ backend: "service", policy: "manual" }));
    const ctx = h.ctx(tmpdir());
    await h.emit("session_start", {}, ctx);
    await h.commands.get("memkernel")?.handler("scope demos", ctx);
    calls.length = 0;
    for (const prompt of ["staging?", "I prefer tea", "remember language: French"]) {
      await h.emit("before_agent_start", {messageType:"user",prompt}, ctx);
      await h.emit("agent_end", {messages:[]}, ctx);
    }
    expect(calls.map(c => c.body.user)).toEqual(["language: French"]);
  });

  test("automatic extraction is opt-in, ignores credentials and isolates tool evidence", async () => {
    const h = makeHarness();
    install(h.pi, parseOptions({backend:"service", policy:"automatic", privacy:{captureAssistant:true, captureToolOutput:true}}));
    const ctx = h.ctx(tmpdir());
    await h.emit("session_start", {}, ctx);
    calls.length = 0;
    for (const prompt of ["Staging moved to 9870", "password=invalid"]) {
      await h.emit("before_agent_start", {messageType:"user",prompt}, ctx);
      await h.emit("tool_result", {toolName:"build",content:[{type:"text", text:"Build passed"}]},ctx);
      await h.emit("agent_end", {messages:[{role:"assistant",content:[{type:"text",text:"Noted"}]}]},ctx);
    }
    expect(calls.filter(c=>c.path.endsWith("turn")).map(c=>c.body.assistant)).toEqual(["Noted"]);
    expect(calls.filter(c=>c.path.endsWith("report")).map(c=>c.body.text)).toEqual(["Build passed"]);
  });

  test("only the current request gets matching memory", async () => {
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    const ctx = h.ctx(cwd);
    await h.emit("session_start", { reason: "startup" }, ctx);
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "which port does staging use?", systemPrompt: "" },
      ctx,
    );
    const messages = [{ role: "user", content: "staging" }];
    const inject = async () => JSON.stringify(await h.emit("context", { messages }, ctx));
    expect(await inject()).toContain("7443");
    await h.emit("before_agent_start", { messageType: "user", prompt: "继续" }, ctx);
    expect(await inject()).not.toContain("7443");
    await h.emit("before_agent_start", { messageType: "user", prompt: "RSS 订阅有什么更新？" }, ctx);
    expect(await inject()).not.toContain("7443");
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
    const turn = calls.filter((c) => c.path === "/v1/ingest/turn" && c.body.user === "something");
    expect(turn.length).toBe(1);
    expect(calls.filter(c => c.path === "/v1/ingest/report")).toHaveLength(1);
    expect(turn[0].body.assistant).toBe("");
    const status = await h.tools.get("memkernel_status")?.execute("c-4", {}, undefined, undefined, ctx);
    expect(status?.content[0].text).toContain("memkernel upstream service");
  });

  test("home is quiet, secrets never reach recall or writes, scopes are isolated", async () => {
    const h = makeHarness();
    piMemKernel(h.pi);
    const ctx = h.ctx(homedir());
    await h.emit("session_start", {}, ctx);
    calls.length = 0;
    for (const prompt of ["治理吧", "staging port?", "记住 api_key=example-secret", "记住 ccswitch://v1/import?config=test"]) {
      await h.emit("before_agent_start", { messageType: "user", prompt }, ctx);
      await h.emit("agent_end", { messages: [] }, ctx);
    }
    const unsafe = { memkernel_recall: { query: "Bearer abcdefghijk" },
      memkernel_remember: { text: "sk-" + "a".repeat(36) }, memkernel_report: { text: "notes", task: "password: abc" } };
    for (const [name, params] of Object.entries(unsafe)) {
      const result = await h.tools.get(name)?.execute("s", params, undefined, undefined, ctx);
      expect(result?.content[0].text).toContain("Skipped");
    }
    expect(calls).toHaveLength(0);
    for (const scope of ["work", "personal"]) {
      await h.commands.get("memkernel")?.handler("scope " + scope, ctx);
      await h.emit("before_agent_start", { messageType: "user", prompt: "staging port?" }, ctx);
    }
    const queries = calls.filter(c => c.path === "/v1/recall");
    expect(queries).toHaveLength(2);
    expect(queries[0].body.project).not.toBe(queries[1].body.project);
  });

  test("custom limits, score and literal prefixes are honored", async () => {
    const opts = parseOptions({backend:"service", recall:{minScore:0.88, maxItems:1}, maxFactLength:30, rememberPrefixes:["save+"]});
    const h = makeHarness();
    install(h.pi, opts);
    const ctx = h.ctx(tmpdir());
    await h.emit("session_start", {}, ctx);
    calls.length = 0;
    for (const prompt of ["save+ port: 8443", "save+ " + "x".repeat(36)]) await h.emit("before_agent_start", {messageType:"user",prompt},ctx);
    expect(calls.map(c=>c.body.user)).toEqual(["port: 8443"]);
    const items = [0.8,0.95,0.99].map(score=>({src:"U",score,text:"match " + score}));
    const text = formatRecall({items,profile:[],failing:false}, "match", opts);
    expect(text).toContain("match 0.95");
    expect(text).not.toContain("match 0.8");
    expect(text).not.toContain("match 0.99");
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
