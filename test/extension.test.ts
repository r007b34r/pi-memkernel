// Extension tests: hooks, tools and commands against a stub ExtensionAPI, using a temp data dir.

import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piMemKernel, { formatRecall, storeConfigFromEnv } from "../src/index";

process.env.PI_MEMKERNEL_LOCAL_LLAMA = "0";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface ToolDef {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: unknown,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;
}

interface CommandDef {
  description: string;
  handler: (args: string, ctx: unknown) => Promise<void>;
}

interface Harness {
  pi: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  tools: Map<string, ToolDef>;
  commands: Map<string, CommandDef>;
  emit(event: string, payload: unknown, ctx?: unknown): Promise<unknown[]>;
  ctx(cwd: string): unknown;
}

function makeHarness(): Harness {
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
    async emit(event, payload, ctx) {
      const out: unknown[] = [];
      for (const h of handlers.get(event) ?? []) out.push(await h(payload, ctx));
      return out;
    },
  };
}

let dataDir: string;

beforeAll(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "pi-memkernel-"));
  process.env.PI_MEMKERNEL_DIR = dataDir;
});

afterEach(() => {
  process.env.PI_MEMKERNEL_DIR = dataDir;
});

describe("storeConfigFromEnv", () => {
  test("defaults to 128 KB and honors PI_MEMKERNEL_BUDGET_KB", () => {
    expect(storeConfigFromEnv({} as NodeJS.ProcessEnv).capacityBytes).toBe(128 * 1024);
    expect(storeConfigFromEnv({ PI_MEMKERNEL_BUDGET_KB: "32" } as NodeJS.ProcessEnv).capacityBytes).toBe(32 * 1024);
    expect(storeConfigFromEnv({ PI_MEMKERNEL_BUDGET_KB: "1" } as NodeJS.ProcessEnv).capacityBytes).toBe(32 * 1024);
    expect(storeConfigFromEnv({ PI_MEMKERNEL_BUDGET_KB: "99999" } as NodeJS.ProcessEnv).capacityBytes).toBe(4096 * 1024);
    expect(storeConfigFromEnv({ PI_MEMKERNEL_BUDGET_KB: "Infinity" } as NodeJS.ProcessEnv).capacityBytes).toBe(128 * 1024);
  });
});

describe("formatRecall", () => {
  test("renders a tagged block and nothing for no hits", () => {
    expect(formatRecall([])).toBe("");
    const text = formatRecall([{ id: 1, text: "port 7443", src: "U", tier: "core", score: 1, tokens: 2 }]);
    expect(text).toContain("<memkernel>");
    expect(text).toContain("[U/core] port 7443");
  });
});

describe("extension lifecycle", () => {
  test("remember, then a later prompt injects the memory", async () => {
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    const ctx = h.ctx(cwd);
    await h.emit("session_start", { reason: "startup" }, ctx);

    const remember = h.tools.get("memkernel_remember");
    expect(remember).toBeDefined();
    await remember?.execute("call-1", { text: "staging port is 7443", tier: "core" }, undefined, undefined, ctx);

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

  test("a fresh extension instance loads the saved store from disk", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    const first = makeHarness();
    piMemKernel(first.pi);
    const ctx = first.ctx(cwd);
    await first.emit("session_start", { reason: "startup" }, ctx);
    await first.tools.get("memkernel_remember")?.execute(
      "call-1",
      { text: "release branch is named release/2.0", tier: "core" },
      undefined,
      undefined,
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));

    const second = makeHarness();
    piMemKernel(second.pi);
    await second.emit("session_start", { reason: "resume" }, second.ctx(cwd));
    const recall = await second.tools.get("memkernel_recall")?.execute(
      "call-2",
      { query: "release branch" },
      undefined,
      undefined,
      second.ctx(cwd),
    );
    expect(recall?.content[0].text).toContain("release/2.0");
  });

  test("tool_result records T evidence and never blocks the tool", async () => {
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    const ctx = h.ctx(cwd);
    await h.emit("session_start", { reason: "startup" }, ctx);
    const before = await h.tools.get("memkernel_status")?.execute("s-1", {}, undefined, undefined, ctx);
    const results = await h.emit(
      "tool_result",
      {
        toolName: "bash",
        toolCallId: "call-9",
        input: { command: "ls" },
        content: [{ type: "text", text: "src index.ts" }],
        details: undefined,
        isError: false,
      },
      ctx,
    );
    expect(results[0]).toBeUndefined();
    const after = await h.tools.get("memkernel_status")?.execute("s-2", {}, undefined, undefined, ctx);
    const beforeItems = (before?.details as { items: number }).items;
    const afterItems = (after?.details as { items: number }).items;
    expect(afterItems).toBe(beforeItems + 1);
  });

  test("status reports the 128 KB budget and pressure", async () => {
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    const ctx = h.ctx(cwd);
    await h.emit("session_start", { reason: "startup" }, ctx);
    const status = await h.tools.get("memkernel_status")?.execute("s-3", {}, undefined, undefined, ctx);
    expect(status?.content[0].text).toContain("128 KB");
    expect(status?.details).toHaveProperty("pressure");
  });

  test("the /memkernel command notifies status", async () => {
    const h = makeHarness();
    piMemKernel(h.pi);
    const cwd = await mkdtemp(join(tmpdir(), "project-"));
    await h.emit("session_start", { reason: "startup" }, h.ctx(cwd));
    const notified: string[] = [];
    const command = h.commands.get("memkernel");
    expect(command).toBeDefined();
    await command?.handler("", { cwd, ui: { notify: (text: string) => notified.push(text) } });
    expect(notified[0]).toContain("memkernel");
  });
});

describe("extension with an HTTP embedding backend", () => {
  test("embeds through the endpoint, reranks, and reports the backend in status", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/embeddings") {
          const body = (await req.json()) as { input: string[] };
          return Response.json({
            data: body.input.map((text, index) => ({
              index,
              embedding: Array.from({ length: 8 }, (_, k) => ((text.charCodeAt(k % text.length) + k) % 5) + 1),
            })),
          });
        }
        if (url.pathname === "/v1/rerank") {
          const body = (await req.json()) as { documents: string[] };
          return Response.json({
            results: body.documents.map((doc, index) => ({ index, score: doc.includes("7443") ? 0.95 : 0.05 })),
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    process.env.PI_MEMKERNEL_EMBED_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.PI_MEMKERNEL_EMBED_MODEL = "test-embed";
    process.env.PI_MEMKERNEL_EMBED_DIM = "8";
    process.env.PI_MEMKERNEL_RERANK_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.PI_MEMKERNEL_RERANK_MODEL = "test-rerank";
    try {
      const h = makeHarness();
      piMemKernel(h.pi);
      const cwd = await mkdtemp(join(tmpdir(), "project-"));
      const ctx = h.ctx(cwd);
      await h.emit("session_start", { reason: "startup" }, ctx);
      await h.tools.get("memkernel_remember")?.execute(
        "c-1",
        { text: "staging port is 7443", tier: "core" },
        undefined,
        undefined,
        ctx,
      );
      const recall = await h.tools.get("memkernel_recall")?.execute(
        "c-2",
        { query: "which port" },
        undefined,
        undefined,
        ctx,
      );
      expect(recall?.content[0].text).toContain("7443");
      const status = await h.tools.get("memkernel_status")?.execute("c-3", {}, undefined, undefined, ctx);
      expect(status?.content[0].text).toContain("http:test-embed");
      expect(status?.content[0].text).toContain("http-rerank:test-rerank");
    } finally {
      delete process.env.PI_MEMKERNEL_EMBED_URL;
      delete process.env.PI_MEMKERNEL_EMBED_MODEL;
      delete process.env.PI_MEMKERNEL_EMBED_DIM;
      delete process.env.PI_MEMKERNEL_RERANK_URL;
      delete process.env.PI_MEMKERNEL_RERANK_MODEL;
      server.stop(true);
    }
  });
});

describe("extension with an extraction model", () => {
  test("agent_end extracts a validated fact into the store", async () => {
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/chat/completions") {
          return Response.json({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    facts: [
                      { op: "add", text: "staging 端口是 7443", tier: "core" },
                      { op: "add", text: "端口 9999 也是 staging", tier: "core" },
                    ],
                  }),
                },
              },
            ],
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    process.env.PI_MEMKERNEL_EXTRACT_URL = `http://127.0.0.1:${server.port}/v1`;
    process.env.PI_MEMKERNEL_EXTRACT_MODEL = "stub";
    try {
      const h = makeHarness();
      piMemKernel(h.pi);
      const cwd = await mkdtemp(join(tmpdir(), "project-"));
      const ctx = h.ctx(cwd);
      await h.emit("session_start", { reason: "startup" }, ctx);
      await h.emit("before_agent_start", { messageType: "user", prompt: "the staging port is 7443", systemPrompt: "" }, ctx);
      await h.emit("agent_end", {
        messages: [{ role: "assistant", content: [{ type: "text", text: "noted" }] }],
      }, ctx);
      const recall = await h.tools.get("memkernel_recall")?.execute(
        "x-1",
        { query: "staging 端口" },
        undefined,
        undefined,
        ctx,
      );
      expect(recall?.content[0].text).toContain("端口是 7443");
      expect(recall?.content[0].text).not.toContain("9999");
      const status = await h.tools.get("memkernel_status")?.execute("x-2", {}, undefined, undefined, ctx);
      expect((status?.details as { items: number }).items).toBe(1);
      expect((status?.details as { extractor: string }).extractor).toBe("stub");
    } finally {
      delete process.env.PI_MEMKERNEL_EXTRACT_URL;
      delete process.env.PI_MEMKERNEL_EXTRACT_MODEL;
      server.stop(true);
    }
  });
});
