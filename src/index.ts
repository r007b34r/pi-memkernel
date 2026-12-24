// Pi extension entry: wires the fixed-byte memory kernel into Pi's session lifecycle, tools and
// commands. Everything privileged lives in the kernel; this file only translates events.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadStore, saveStore, storePath } from "./kernel/persist";
import { MemStore, type RecallHit, type StoreConfig } from "./kernel/store";

const TOOL_PREFIX = "memkernel";
const MAX_TOOL_TEXT = 1200;

export interface KernelConfig extends StoreConfig {}

export function storeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): StoreConfig {
  const rawKb = Number(env.PI_MEMKERNEL_BUDGET_KB ?? 128);
  const kb = Number.isFinite(rawKb) ? Math.min(4096, Math.max(32, rawKb)) : 128;
  const rawTokens = Number(env.PI_MEMKERNEL_READ_TOKENS ?? 1200);
  const readTokens = Number.isFinite(rawTokens) ? Math.max(64, rawTokens) : 1200;
  return {
    capacityBytes: Math.round(kb * 1024),
    lowWater: 0.85,
    readTokenBudget: readTokens,
    verifyEveryOp: true,
  };
}

export function formatRecall(hits: RecallHit[]): string {
  if (hits.length === 0) return "";
  const lines = hits.map((h) => `- [${h.src}/${h.tier}] ${h.text}`);
  return `<memkernel>\n${lines.join("\n")}\n</memkernel>`;
}

function clampText(text: string): string {
  const clean = text.trim();
  return clean.length > MAX_TOOL_TEXT ? `${clean.slice(0, MAX_TOOL_TEXT)}…` : clean;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

export default function piMemKernel(pi: ExtensionAPI): void {
  const config = storeConfigFromEnv();
  let store = new MemStore(config);
  let cwd = process.cwd();
  let saveChain: Promise<void> = Promise.resolve();

  const persist = (): void => {
    const snapshot = store;
    const dir = cwd;
    saveChain = saveChain.then(() => saveStore(dir, snapshot)).catch(() => undefined);
  };

  const status = (): string => {
    const layout = store.layout;
    return [
      `memkernel ${store.count()} items, ${(store.pressure() * 100).toFixed(1)}% pressure`,
      `budget ${Math.round(layout.capacityBytes / 1024)} KB (${layout.layoutBytes} B layout, ${layout.slackBytes} B slack)`,
      `zones P=${layout.P} I=${layout.I} M=${layout.M} E=${layout.E} G=${layout.G}`,
      `store ${storePath(cwd)}`,
    ].join("\n");
  };

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    cwd = ctx.cwd;
    store = await loadStore(cwd, config);
  });

  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user" || typeof event.prompt !== "string") return undefined;
    const prompt = event.prompt.trim();
    if (!prompt) return undefined;
    const hits = store.recall(prompt, config.readTokenBudget);
    const injected = formatRecall(hits);
    const message = injected ? { customType: "memkernel", content: injected, display: false } : undefined;
    try {
      store.put({ text: clampText(prompt), src: "U", kind: "episodic", owner: "user", tier: "event" });
      store.advanceTurn();
      persist();
    } catch {
      // A full store or an empty prompt never blocks the run; recall still happened.
    }
    return message ? { message } : undefined;
  });

  pi.on("tool_result", async (event) => {
    if (event.toolName.startsWith(TOOL_PREFIX)) return undefined;
    const text = contentText(event.content);
    if (!text.trim() || event.isError) return undefined;
    try {
      store.put({ text: `${event.toolName}: ${clampText(text)}`, src: "T", kind: "episodic", owner: "tool", tier: "buffer" });
      persist();
    } catch {
      // Untrusted tool output is best-effort; never fail the tool call over memory pressure.
    }
    return undefined;
  });

  pi.on("agent_end", async (event) => {
    for (const msg of event.messages) {
      if (!msg || typeof msg !== "object" || msg.role !== "assistant") continue;
      const text = contentText(msg.content);
      if (!text.trim()) continue;
      try {
        store.put({ text: clampText(text), src: "A", kind: "episodic", owner: "assistant", tier: "buffer" });
      } catch {
        // Assistant chatter is the lowest-trust tier and can be dropped under pressure.
      }
    }
    persist();
  });

  pi.on("session_shutdown", async () => {
    await saveChain;
  });

  pi.registerTool({
    name: "memkernel_recall",
    label: "MemKernel Recall",
    description: "Search the fixed-byte project memory and return the most relevant stored items.",
    promptSnippet: "Recall project memory from the fixed-byte MemKernel store",
    promptGuidelines: [
      "Use memkernel_recall when a question depends on facts, decisions or preferences from earlier sessions.",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "What to search memory for" }),
      budget: Type.Optional(Type.Number({ description: "Maximum memory tokens to return" })),
    }),
    async execute(_toolCallId, params) {
      const hits = store.recall(params.query, params.budget ?? config.readTokenBudget);
      const text = hits.length === 0 ? "No memory matched." : hits.map((h) => `[${h.src}/${h.tier}] ${h.text}`).join("\n");
      return {
        content: [{ type: "text", text }],
        details: { hits, count: hits.length, pressure: store.pressure() },
      };
    },
  });

  pi.registerTool({
    name: "memkernel_remember",
    label: "MemKernel Remember",
    description: "Store a user-asserted fact, rule or preference in durable project memory (trust U).",
    promptSnippet: "Store a durable user rule or fact in project memory",
    promptGuidelines: [
      "Use memkernel_remember when the user states a durable preference, constraint or project fact that must survive compaction.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "The fact or rule to remember" }),
      tier: Type.Optional(Type.Union([Type.Literal("core"), Type.Literal("durable"), Type.Literal("event"), Type.Literal("buffer")])),
      kind: Type.Optional(Type.Union([Type.Literal("fact"), Type.Literal("episodic"), Type.Literal("style_focus")])),
      entities: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_toolCallId, params) {
      const item = store.put({
        text: params.text,
        src: "U",
        kind: params.kind ?? "fact",
        owner: "user",
        tier: params.tier ?? "durable",
        entities: params.entities ?? [],
      });
      store.advanceTurn();
      persist();
      return {
        content: [{ type: "text", text: `Stored as #${item.id} [U/${item.tier}]` }],
        details: { id: item.id, pressure: store.pressure() },
      };
    },
  });

  pi.registerTool({
    name: "memkernel_report",
    label: "MemKernel Report",
    description: "Record tool or subagent output in project memory as untrusted evidence (trust T).",
    promptSnippet: "Record tool or subagent findings as untrusted memory evidence",
    promptGuidelines: [
      "Use memkernel_report to keep a tool result or subagent finding for later without giving it user-level trust.",
    ],
    parameters: Type.Object({
      text: Type.String({ description: "The finding to record" }),
      task: Type.Optional(Type.String({ description: "What task produced it" })),
    }),
    async execute(_toolCallId, params) {
      const item = store.put({
        text: params.task ? `${params.task}: ${clampText(params.text)}` : clampText(params.text),
        src: "T",
        kind: "episodic",
        owner: "tool",
        tier: "event",
      });
      persist();
      return {
        content: [{ type: "text", text: `Recorded as #${item.id} [T/${item.tier}], cannot overwrite user rules.` }],
        details: { id: item.id, pressure: store.pressure() },
      };
    },
  });

  pi.registerTool({
    name: "memkernel_status",
    label: "MemKernel Status",
    description: "Report memory usage, pressure and the fixed-byte layout of the project store.",
    promptSnippet: "Inspect the MemKernel store capacity and pressure",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: status() }],
        details: {
          items: store.count(),
          pressure: store.pressure(),
          layout: store.layout,
          storePath: storePath(cwd),
        },
      };
    },
  });

  pi.registerCommand("memkernel", {
    description: "Show MemKernel store status for this project",
    handler: async (_args, ctx) => {
      ctx.ui.notify(status(), "info");
    },
  });
}
