// Pi extension entry: wires the fixed-byte memory kernel into Pi's session lifecycle, tools and
// commands. Everything privileged lives in the kernel; this file only translates events and
// attaches the optional embedding/reranking backends.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  HashEmbedder,
  createEmbedder,
  createReranker,
  quantizeInt8,
  type Embedder,
  type EmbedderConfig,
  type Reranker,
  type RerankerConfig,
} from "./kernel/embed";
import { applyFacts, consolidateWithLlm, extractConfigFromEnv, extractFromTurn } from "./kernel/extract";
import { findLocalModels, startLocalServers, type LocalServers } from "./kernel/llama";
import { loadStore, saveStore, storePath } from "./kernel/persist";
import { MemStore, type ItemInput, type RecallHit, type ScoredHit, type StoreConfig } from "./kernel/store";

const TOOL_PREFIX = "memkernel";
const MAX_TOOL_TEXT = 1200;
const WAKE_TURNS = 20;

function localModelsEnabled(env: NodeJS.ProcessEnv): boolean {
  if (env.PI_MEMKERNEL_LOCAL_LLAMA === "0") return false;
  if (env.PI_MEMKERNEL_EMBED_URL && env.PI_MEMKERNEL_EMBED_MODEL) return false;
  return findLocalModels(env) !== null;
}

export function embedConfigFromEnv(env: NodeJS.ProcessEnv = process.env): EmbedderConfig {
  const remote = Boolean(env.PI_MEMKERNEL_EMBED_URL && env.PI_MEMKERNEL_EMBED_MODEL);
  const rawDim = Number(env.PI_MEMKERNEL_EMBED_DIM ?? (remote || localModelsEnabled(env) ? 256 : 64));
  const dim = Number.isFinite(rawDim) ? Math.min(1024, Math.max(32, Math.round(rawDim))) : 64;
  return {
    url: env.PI_MEMKERNEL_EMBED_URL,
    model: env.PI_MEMKERNEL_EMBED_MODEL,
    apiKey: env.PI_MEMKERNEL_EMBED_KEY,
    dim,
  };
}

export function rerankConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RerankerConfig {
  return {
    url: env.PI_MEMKERNEL_RERANK_URL,
    model: env.PI_MEMKERNEL_RERANK_MODEL,
    apiKey: env.PI_MEMKERNEL_RERANK_KEY,
  };
}

export function storeConfigFromEnv(env: NodeJS.ProcessEnv = process.env, dim?: number): StoreConfig {
  const rawKb = Number(env.PI_MEMKERNEL_BUDGET_KB ?? 128);
  const kb = Number.isFinite(rawKb) ? Math.min(4096, Math.max(32, rawKb)) : 128;
  const rawTokens = Number(env.PI_MEMKERNEL_READ_TOKENS ?? 1200);
  const readTokens = Number.isFinite(rawTokens) ? Math.max(64, rawTokens) : 1200;
  return {
    capacityBytes: Math.round(kb * 1024),
    dim: dim ?? embedConfigFromEnv(env).dim,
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

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

export default function piMemKernel(pi: ExtensionAPI): void {
  const embedConfig = embedConfigFromEnv();
  const config = storeConfigFromEnv(process.env, embedConfig.dim);
  let embedder: Embedder = createEmbedder(embedConfig);
  const fallback = new HashEmbedder(config.dim ?? 64);
  let reranker: Reranker | null = createReranker(rerankConfigFromEnv());
  const localModels = localModelsEnabled(process.env) ? findLocalModels(process.env) : null;
  let localServers: LocalServers | null = null;
  const extractConfig = extractConfigFromEnv();
  let store = new MemStore(config);
  let cwd = process.cwd();
  let saveChain: Promise<void> = Promise.resolve();
  let turnsSinceSleep = 0;
  let writeErrors = 0;
  let lastUser = "";
  let lastToolText = "";

  const persist = (): void => {
    const snapshot = store;
    const dir = cwd;
    saveChain = saveChain.then(() => saveStore(dir, snapshot)).catch(() => undefined);
  };

  /** Embed one text with the configured backend; fall back to the hash vector when it fails. */
  const embedOne = async (text: string): Promise<Int8Array> => {
    try {
      const [vec] = await embedder.embed([text]);
      return quantizeInt8(vec);
    } catch {
      return quantizeInt8(await fallback.embed([text]).then((v) => v[0]));
    }
  };

  const ingest = async (input: ItemInput): Promise<ItemInput> => {
    const vector = input.vector ?? (await embedOne(input.text.trim()));
    return { ...input, vector };
  };

  const write = async (input: ItemInput) => store.put(await ingest(input));

  const recallAsync = async (query: string, budgetTokens?: number): Promise<RecallHit[]> => {
    const qVec = await embedOne(query);
    let candidates: ScoredHit[] = store.search(query, qVec);
    if (reranker && candidates.length > 0) {
      try {
        const scores = await reranker.rerank(
          query,
          candidates.map((c) => c.text),
        );
        const max = Math.max(...candidates.map((c) => c.score), 1e-9);
        candidates = candidates.map((c, i) => ({
          ...c,
          score: 0.5 * (c.score / max) + 0.5 * sigmoid(scores[i] ?? 0),
        }));
      } catch {
        // A failing reranker leaves the fused BM25 + vector order in place.
      }
    }
    return store.trimHits(candidates, budgetTokens);
  };

  const status = (): string => {
    const layout = store.layout;
    return [
      `memkernel ${store.count()} items, ${(store.pressure() * 100).toFixed(1)}% pressure`,
      `budget ${Math.round(layout.capacityBytes / 1024)} KB (${layout.layoutBytes} B layout, ${layout.slackBytes} B slack)`,
      `zones P=${layout.P} I=${layout.I} M=${layout.M} E=${layout.E} G=${layout.G}`,
      `embed ${embedder.name} dim=${layout.dim}${reranker ? `, rerank ${reranker.name}` : ""}`,
      `extract ${extractConfig.url && extractConfig.model ? `${extractConfig.model}` : "off"}${writeErrors ? `, write errors ${writeErrors}` : ""}`,
      `store ${storePath(cwd)}`,
    ].join("\n");
  };

  // Optional periodic consolidation when the store is under pressure.
  const maybeConsolidate = async (): Promise<void> => {
    turnsSinceSleep++;
    if (turnsSinceSleep < WAKE_TURNS || store.pressure() < (config.lowWater ?? 0.85)) return;
    turnsSinceSleep = 0;
    try {
      if (extractConfig.url && extractConfig.model) {
        await consolidateWithLlm(extractConfig, store);
      } else {
        store.consolidate();
      }
      persist();
    } catch {
      // Consolidation is best-effort; a failed merge must not break the turn.
    }
  };

  const extractAndApply = async (assistantText: string): Promise<void> => {
    if (!extractConfig.url || !extractConfig.model) return;
    if (!lastUser && !assistantText) return;
    const turn = { user: lastUser, assistant: assistantText, toolText: lastToolText || undefined };
    lastToolText = "";
    const existing = store.items().filter((it) => it.kind === "fact").map((it) => it.text);
    const result = await extractFromTurn(extractConfig, turn, existing, new Date().getFullYear());
    if (process.env.PI_MEMKERNEL_DEBUG) {
      process.stderr.write(`[memkernel] extract facts=${result.facts.length} dropped=${result.dropped} error=${result.error ?? ""}\n`);
    }
    if (result.error) {
      writeErrors++;
      return;
    }
    if (result.facts.length === 0) return;
    const src = lastUser.trim() ? "U" : "A";
    const owner = lastUser.trim() ? "user" : "assistant";
    try {
      applyFacts(store, result.facts, src, owner, `${turn.user}\n${turn.assistant}\n${turn.toolText ?? ""}`);
    } catch {
      writeErrors++;
    }
  };

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    cwd = ctx.cwd;
    if (localModels && !localServers) {
      try {
        localServers = await startLocalServers(localModels);
        embedder = createEmbedder({ url: localServers.embedUrl, model: "qwen3-embedding-0.6b", dim: config.dim ?? 256 });
        if (!reranker) reranker = createReranker({ url: localServers.rerankUrl, model: "qwen3-reranker-0.6b" });
      } catch {
        // Missing binary or model leaves the hash embedder in place.
        localServers = null;
      }
    }
    store = await loadStore(cwd, config);
  });

  pi.on("before_agent_start", async (event) => {
    if (event.messageType !== "user" || typeof event.prompt !== "string") return undefined;
    const prompt = event.prompt.trim();
    if (!prompt) return undefined;
    lastUser = prompt;
    const hits = await recallAsync(prompt, config.readTokenBudget);
    const injected = formatRecall(hits);
    const message = injected ? { customType: "memkernel", content: injected, display: false } : undefined;
    try {
      // With an extractor configured, the raw turn is only a source for fact extraction;
      // without one it is stored directly as a U event.
      if (!(extractConfig.url && extractConfig.model)) {
        await write({ text: clampText(prompt), src: "U", kind: "episodic", owner: "user", tier: "event" });
      }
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
      await write({ text: `${event.toolName}: ${clampText(text)}`, src: "T", kind: "episodic", owner: "tool", tier: "buffer" });
      lastToolText = clampText(text).slice(0, 4000);
      persist();
    } catch {
      // Untrusted tool output is best-effort; never fail the tool call over memory pressure.
    }
    return undefined;
  });

  pi.on("agent_end", async (event) => {
    let assistantText = "";
    for (const msg of event.messages) {
      if (!msg || typeof msg !== "object" || msg.role !== "assistant") continue;
      const text = contentText(msg.content);
      if (!text.trim()) continue;
      assistantText = text;
      if (!(extractConfig.url && extractConfig.model)) {
        try {
          await write({ text: clampText(text), src: "A", kind: "episodic", owner: "assistant", tier: "buffer" });
        } catch {
          // Assistant chatter is the lowest-trust tier and can be dropped under pressure.
        }
      }
    }
    await extractAndApply(assistantText);
    await maybeConsolidate();
    persist();
  });

  pi.on("session_shutdown", async () => {
    await saveChain;
    if (localServers) {
      localServers.stop();
      localServers = null;
    }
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
      const hits = await recallAsync(params.query, params.budget ?? config.readTokenBudget);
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
      tier: Type.Optional(
        Type.Union([Type.Literal("core"), Type.Literal("durable"), Type.Literal("event"), Type.Literal("buffer")]),
      ),
      kind: Type.Optional(Type.Union([Type.Literal("fact"), Type.Literal("episodic"), Type.Literal("style_focus")])),
      entities: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_toolCallId, params) {
      const item = await write({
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
        content: [{ type: "text", text: `Stored as #${item.id} [${item.src}/${item.tier}]` }],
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
      const item = await write({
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
          embedder: embedder.name,
          reranker: reranker?.name ?? null,
          extractor: extractConfig.url && extractConfig.model ? extractConfig.model : null,
          writeErrors,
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
