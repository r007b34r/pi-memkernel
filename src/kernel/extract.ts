// Background fact extraction and LLM consolidation, ported from MemKernel's write/sleep pipeline:
// extracted facts go through calendar-anchor and literal provenance checks before touching the store.

import { cosine as vectorCosine } from "./store";
import type { ItemTier, MemStore } from "./store";

export interface ExtractConfig {
  url?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
  maxFacts?: number;
}

export interface ExtractedFact {
  op: "add" | "supersede";
  text: string;
  tier?: ItemTier;
  replaces?: string;
  entities?: string[];
}

export interface ExtractTurn {
  user: string;
  assistant: string;
  toolText?: string;
}

export interface ExtractionResult {
  facts: ExtractedFact[];
  dropped: number;
  error?: string;
}

const PORT_RE = /(?:port|端口)\s*(?:is|is set to|为|是|[:=：])?\s*(\d{2,5})/giu;
const PATH_RE = /(?:^|\s)((?:\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)+)/gu;
const CODE_RE = /\b([A-Z][A-Z0-9_]{3,}|E\d{2,5})\b/g;

/** Collect the literal tokens a fact is allowed to mention: ports, paths and error codes from source. */
export function sourceLiterals(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(PORT_RE)) out.add(m[1]);
  for (const m of source.matchAll(PATH_RE)) out.add(m[1]);
  for (const m of source.matchAll(CODE_RE)) out.add(m[1]);
  for (const m of source.matchAll(/\b\d{4,5}\b/g)) out.add(m[0]);
  return out;
}

/** Drop a fact that invents a port, path or error code absent from the source text. */
export function hasLiteralProvenance(fact: string, source: string): boolean {
  const allowed = sourceLiterals(source);
  for (const m of fact.matchAll(PORT_RE)) if (!allowed.has(m[1])) return false;
  for (const m of fact.matchAll(PATH_RE)) {
    const path = m[1];
    if (path.includes("/") && !source.includes(path)) return false;
  }
  for (const m of fact.matchAll(CODE_RE)) {
    const code = m[1];
    if (/^[A-Z][A-Z0-9_]{3,}$/.test(code) && !source.includes(code)) return false;
  }
  return true;
}

/** Relative dates must resolve within ±5 years of the source context year. */
export function calendarAnchorOk(fact: string, contextYear: number): boolean {
  for (const m of fact.matchAll(/\b(1[89]\d{2}|20\d{2})\b/g)) {
    const year = Number(m[1]);
    if (Math.abs(year - contextYear) > 5) return false;
  }
  return true;
}

export function buildExtractionPrompt(turn: ExtractTurn, existing: string[]): string {
  return [
    "Extract durable facts from this turn as JSON. Reply with {\"facts\":[{\"op\":\"add\"|\"supersede\",\"text\":\"...\",\"tier\":\"core\"|\"durable\"|\"event\",\"entities\":[\"names\"],\"replaces\":\"exact text of an existing fact when op=supersede\"}]}.",
    "Rules: one short fact per entry; keep ports, paths and error codes exactly as written; never invent values; resolve relative dates; if nothing durable was said return {\"facts\":[]}.",
    `Existing facts: ${JSON.stringify(existing.slice(0, 40))}`,
    `User: ${turn.user}`,
    `Assistant: ${turn.assistant}`,
    turn.toolText ? `Tool output: ${turn.toolText}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function extractConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ExtractConfig {
  return {
    url: env.PI_MEMKERNEL_EXTRACT_URL ?? env.OPENAI_BASE_URL,
    model: env.PI_MEMKERNEL_EXTRACT_MODEL ?? env.PI_MEMKERNEL_MODEL,
    apiKey: env.PI_MEMKERNEL_EXTRACT_KEY ?? env.OPENAI_API_KEY,
    maxFacts: 8,
  };
}

export async function callChat(cfg: ExtractConfig, prompt: string): Promise<string> {
  const url = (cfg.url ?? "").replace(/\/+$/, "");
  if (!url || !cfg.model) throw new Error("extraction model not configured");
  const res = await fetch(`${url}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: cfg.model,
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
    }),
    signal: AbortSignal.timeout(cfg.timeoutMs ?? 30000),
  });
  if (!res.ok) throw new Error(`extraction endpoint returned ${res.status}`);
  const payload = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("extraction response has no content");
  return content;
}

export function parseFacts(content: string, maxFacts = 8): ExtractedFact[] {
  // Some chat models emit full-width quotes ("facts" / ‘add’); normalize before parsing.
  const ascii = content.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  const start = ascii.indexOf("{");
  const end = ascii.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("extraction reply is not JSON");
  const parsed = JSON.parse(ascii.slice(start, end + 1)) as { facts?: unknown };
  if (!Array.isArray(parsed.facts)) throw new Error("extraction reply has no facts array");
  const out: ExtractedFact[] = [];
  for (const raw of parsed.facts.slice(0, maxFacts)) {
    if (!raw || typeof raw !== "object") continue;
    const f = raw as Record<string, unknown>;
    if (typeof f.text !== "string" || !f.text.trim()) continue;
    const op = f.op === "supersede" ? "supersede" : "add";
    const tier =
      f.tier === "core" || f.tier === "durable" || f.tier === "event" || f.tier === "buffer" ? f.tier : "event";
    const fact: ExtractedFact = { op, text: f.text.trim(), tier };
    if (typeof f.replaces === "string" && f.replaces.trim()) fact.replaces = f.replaces.trim();
    if (Array.isArray(f.entities)) {
      const names = f.entities.filter((e): e is string => typeof e === "string" && e.trim().length > 0).slice(0, 4);
      if (names.length > 0) fact.entities = names;
    }
    out.push(fact);
  }
  return out;
}

/** Extract facts from one turn, then validate every fact against its source before returning it. */
export async function extractFromTurn(
  cfg: ExtractConfig,
  turn: ExtractTurn,
  existing: string[],
  contextYear: number,
): Promise<ExtractionResult> {
  try {
    const content = await callChat(cfg, buildExtractionPrompt(turn, existing));
    const raw = parseFacts(content, cfg.maxFacts ?? 8);
    const source = `${turn.user}\n${turn.assistant}\n${turn.toolText ?? ""}`;
    const kept: ExtractedFact[] = [];
    let dropped = 0;
    for (const fact of raw) {
      if (!hasLiteralProvenance(fact.text, source) || !calendarAnchorOk(fact.text, contextYear)) {
        dropped++;
        continue;
      }
      kept.push(fact);
    }
    return { facts: kept, dropped };
  } catch (err) {
    return { facts: [], dropped: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Apply validated facts to the store. User-turn facts are U, tool facts are T, rest A. */
export function applyFacts(
  store: MemStore,
  facts: ExtractedFact[],
  src: "U" | "T" | "A",
  owner: "user" | "assistant" | "tool",
  sourceText: string,
): number {
  let applied = 0;
  for (const fact of facts) {
    if (!fact.text.trim()) continue;
    const input = {
      text: fact.text,
      src,
      owner,
      tier: fact.tier ?? "event",
      kind: "fact" as const,
      entities: fact.entities ?? [],
    };
    if (fact.op === "supersede" && fact.replaces) {
      const target = store.items().find((it) => it.text.trim() === fact.replaces?.trim());
      if (target) {
        try {
          store.supersede(target.id, input);
          applied++;
        } catch {
          // A lower-trust source cannot supersede a higher-trust item.
        }
        continue;
      }
    }
    try {
      if (!hasLiteralProvenance(fact.text, sourceText)) continue;
      store.put(input);
      applied++;
    } catch {
      // Source locks and budgets are intentional rejections; skip this fact.
    }
  }
  return applied;
}

/** LLM-assisted consolidation: near-duplicate clusters are merged into one statement. */
export async function consolidateWithLlm(cfg: ExtractConfig, store: MemStore, theta = 0.88): Promise<number> {
  const items = store.items();
  const seen = new Set<number>();
  let merged = 0;
  for (const a of items) {
    if (seen.has(a.id)) continue;
    const cluster = items.filter(
      (b) =>
        !seen.has(b.id) &&
        b.src === a.src &&
        b.id !== a.id &&
        (() => {
          const va = store.indexVector(a.id);
          const vb = store.indexVector(b.id);
          return !!va && !!vb && vectorCosine(va, vb) >= theta;
        })(),
    );
    if (cluster.length === 0) continue;
    const group = [a, ...cluster];
    const texts = group.map((it) => it.text);
    let mergedText: string | null = null;
    try {
      const reply = await callChat(
        cfg,
        `Merge these memories into one short fact that keeps every port, path and constraint. Reply with JSON {"text":"..."}.\n${JSON.stringify(texts)}`,
      );
      const parsed = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1)) as { text?: string };
      if (typeof parsed.text === "string" && parsed.text.trim()) mergedText = parsed.text.trim();
    } catch {
      mergedText = null;
    }
    if (!mergedText) continue;
    const keeper = group.reduce((x, y) => (x.tokens.length >= y.tokens.length ? x : y));
    try {
      store.supersede(keeper.id, {
        text: mergedText,
        src: a.src,
        owner: a.owner,
        tier: a.tier,
        kind: a.kind,
        entities: store.entitiesOf(keeper.id),
      });
      for (const g of group) {
        if (g.id === keeper.id) continue;
        store.remove(g.id);
        seen.add(g.id);
      }
      seen.add(a.id);
      merged++;
    } catch {
      // Keep the cluster untouched when a merge is rejected.
    }
  }
  return merged;
}
