// Five-zone fixed-byte memory store: slot layout, U>T>A trust ring, eviction, transactions and
// the eight invariants ported from MemKernel cpp/src/mk_store.cpp.

import { diffuseByEntities, logDetSelect } from "./select";
import {
  computeLayout,
  K_EDGE_ENTRY_BYTES,
  K_ENT_ENTRY_BYTES,
  K_ITEM_ENTRY_BYTES,
  K_NAME_BYTES_PER_ENT,
  type Layout,
  type LayoutConfig,
} from "./layout";

export type ItemSrc = "U" | "T" | "A";
export type ItemOwner = "user" | "assistant" | "other" | "tool";
export type ItemTier = "core" | "durable" | "event" | "buffer";
export type ItemKind = "buffer" | "episodic" | "fact" | "style_focus";

export interface StoreConfig extends LayoutConfig {
  lowWater?: number;
  maxEntitiesPerItem?: number;
  readTokenBudget?: number;
  verifyEveryOp?: boolean;
}

export interface ItemInput {
  text: string;
  src: ItemSrc;
  kind?: ItemKind;
  owner?: ItemOwner;
  tier?: ItemTier;
  entities?: string[];
  /** Optional precomputed int8 embedding; defaults to the hashed trigram vector. */
  vector?: Int8Array;
}

export interface ScoredHit {
  id: number;
  text: string;
  src: ItemSrc;
  tier: ItemTier;
  tokens: number;
  score: number;
  vec: Float32Array;
}

export interface Item {
  id: number;
  text: string;
  tokens: number[];
  src: ItemSrc;
  owner: ItemOwner;
  kind: ItemKind;
  tier: ItemTier;
  created: number;
  lastHit: number;
  hits: number;
  pages: number[];
  indexSlots: number[];
}

export interface RecallHit {
  id: number;
  text: string;
  src: ItemSrc;
  tier: ItemTier;
  score: number;
  tokens: number;
}

interface Page {
  next: number | null;
  tokens: number[];
}

interface IndexEntry {
  itemId: number;
  vec: Int8Array;
}

interface Ent {
  name: string;
  canonicalId: number;
  degree: number;
}

interface Edge {
  entId: number;
  itemId: number;
}

interface State {
  items: (Item | null)[];
  pages: (Page | null)[];
  index: (IndexEntry | null)[];
  ents: (Ent | null)[];
  edges: (Edge | null)[];
  nameUsed: number;
  turn: number;
}

interface Snapshot {
  version: 1;
  layout: Layout;
  config: StoreConfig;
  state: State;
}

export class InvariantError extends Error {}
export class SourceLockError extends Error {}
export class BudgetError extends Error {}

const SRC_RANK: Record<ItemSrc, number> = { U: 3, T: 2, A: 1 };
const TIER_RANK: Record<ItemTier, number> = { buffer: 0, event: 1, durable: 2, core: 3 };
const LEXICAL_SPLIT = /[^\p{L}\p{N}]+/u;
const STOP = new Set(
  "the a an in on at to for of and or is was are were be been with by from as that this it he she they his her their about into up out if not no yes had has have did do does would could should will can may might very just also more most some any all both each other than then when where who what which how why because while during before after since until".split(
    " ",
  ),
);

const CJK = /[㐀-䶿一-鿿豈-﫿]/u;

/** Latin words plus CJK unigrams and bigrams, so Chinese text has lexical tokens too. */
function tokenize(text: string): string[] {
  const norm = text.toLowerCase();
  const out: string[] = [];
  for (const m of norm.matchAll(/[a-z0-9_]+/g)) {
    const tok = m[0];
    if (tok.length >= 2 && !STOP.has(tok)) out.push(tok);
  }
  const cjk = [...norm].filter((ch) => CJK.test(ch));
  for (let i = 0; i < cjk.length; i++) {
    out.push(cjk[i]);
    if (i + 1 < cjk.length) out.push(cjk[i] + cjk[i + 1]);
  }
  return out;
}

function hash32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 24-bit token ids, matching the 3-byte token slot in a page. */
export function tokenIds(tokens: string[]): number[] {
  return tokens.map((tok) => hash32(tok) & 0xffffff);
}

/** Hashed character-trigram vector, L2-normalized and quantized to int8 (dim bytes). */
export function embed(text: string, dim: number): Int8Array {
  const vec = new Float32Array(dim);
  const norm = ` ${text.toLowerCase().replace(LEXICAL_SPLIT, " ").trim()} `;
  for (let i = 0; i + 3 <= norm.length; i++) {
    const gram = norm.slice(i, i + 3);
    const h = hash32(gram);
    vec[h % dim] += (h & 0x100) === 0 ? 1 : -1;
  }
  let norm2 = 0;
  for (let i = 0; i < dim; i++) norm2 += vec[i] * vec[i];
  const inv = norm2 > 0 ? 1 / Math.sqrt(norm2) : 0;
  const out = new Int8Array(dim);
  for (let i = 0; i < dim; i++) out[i] = Math.max(-127, Math.min(127, Math.round(vec[i] * inv * 127)));
  return out;
}

export function cosine(a: Int8Array, b: Int8Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/** Retention weight from MemKernel trust_retention_weight: source and tier decide lifespan. */
export function retentionWeight(src: ItemSrc, tier: ItemTier, hits: number, age: number): number {
  const s = src === "U" ? 1.0 : src === "T" ? 0.72 : 0.65;
  const t = tier === "core" ? 1.6 : tier === "durable" ? 1.25 : tier === "event" ? 0.9 : 0.45;
  const hitBonus = 1 + Math.min(1, hits * 0.1);
  const recency = 1 / (1 + Math.max(0, age) / 200);
  return s * t * hitBonus * recency;
}

export class MemStore {
  readonly layout: Layout;
  readonly config: StoreConfig;
  private state: State;
  private txDepth = 0;
  private txBackup: State | null = null;

  constructor(config: StoreConfig) {
    this.config = config;
    this.layout = computeLayout(config);
    this.state = this.emptyState();
  }

  private emptyState(): State {
    const { M, P, I, E, G } = this.layout;
    return {
      items: Array<Item | null>(M).fill(null),
      pages: Array<Page | null>(P).fill(null),
      index: Array<IndexEntry | null>(I).fill(null),
      ents: Array<Ent | null>(E).fill(null),
      edges: Array<Edge | null>(G).fill(null),
      nameUsed: 0,
      turn: 0,
    };
  }

  // ---------------------------------------------------------------- accounting

  usedBytes(): number {
    const s = this.state;
    let pages = 0;
    let index = 0;
    let items = 0;
    let ents = 0;
    let edges = 0;
    for (const p of s.pages) if (p) pages++;
    for (const e of s.index) if (e) index++;
    for (const it of s.items) if (it) items++;
    for (const e of s.ents) if (e) ents++;
    for (const e of s.edges) if (e) edges++;
    return (
      pages * this.layout.pageBytes +
      index * this.layout.indexEntryBytes +
      items * K_ITEM_ENTRY_BYTES +
      ents * K_ENT_ENTRY_BYTES +
      s.nameUsed +
      edges * K_EDGE_ENTRY_BYTES
    );
  }

  /** Bytes occupied by the five zones, plus the transaction reserve. Always equals layoutBytes. */
  bufferBytes(): number {
    return this.layout.layoutBytes;
  }

  pressure(): number {
    const usable = this.layout.layoutBytes - this.layout.txBytes;
    return usable > 0 ? this.usedBytes() / usable : 1;
  }

  count(): number {
    return this.state.items.filter((it) => it !== null).length;
  }

  items(): Item[] {
    return this.state.items.filter((it): it is Item => it !== null);
  }

  get(id: number): Item | undefined {
    return this.items().find((it) => it.id === id);
  }

  // ---------------------------------------------------------------- invariants

  verifyInvariants(): void {
    const L = this.layout;
    const s = this.state;
    // 1. physical byte budget: the zone arrays have the layout's exact sizes and occupy at most the usable budget
    if (this.bufferBytes() !== L.layoutBytes || L.layoutBytes > L.capacityBytes) {
      throw new InvariantError("byte budget mismatch");
    }
    if (s.items.length !== L.M || s.pages.length !== L.P || s.index.length !== L.I || s.ents.length !== L.E || s.edges.length !== L.G) {
      throw new InvariantError("zone array length mismatch");
    }
    if (this.usedBytes() > L.layoutBytes - L.txBytes) throw new InvariantError("used bytes exceed usable budget");
    // 2. page chains: acyclic, unshared, exact token counts
    const usedPage = new Set<number>();
    let styleCount = 0;
    for (const it of s.items) {
      if (!it) continue;
      if (it.kind === "style_focus") styleCount++;
      let cur: number | null = it.pages.length > 0 ? it.pages[0] : null;
      let nPages = 0;
      let nTokens = 0;
      while (cur !== null) {
        if (cur < 0 || cur >= L.P) throw new InvariantError("page id out of range");
        if (usedPage.has(cur)) throw new InvariantError("page shared or cyclic");
        const pg = s.pages[cur];
        if (!pg) throw new InvariantError("reachable page lacks used flag");
        if (pg.tokens.length > L.pageTokens) throw new InvariantError("page n_used exceeds page_tokens");
        usedPage.add(cur);
        nTokens += pg.tokens.length;
        nPages++;
        cur = pg.next;
      }
      if (nPages !== it.pages.length || nTokens !== it.tokens.length) {
        throw new InvariantError("item page/token count mismatch");
      }
    }
    for (let p = 0; p < L.P; p++) {
      if ((s.pages[p] !== null) !== usedPage.has(p)) throw new InvariantError("orphan/unmarked page mismatch");
    }
    // 3. index slot reference consistency
    const idxCounts = new Map<number, number>();
    for (const e of s.index) {
      if (!e) continue;
      const it = s.items[e.itemId];
      if (!it) throw new InvariantError("index slot points to inactive item");
      idxCounts.set(e.itemId, (idxCounts.get(e.itemId) ?? 0) + 1);
    }
    for (const it of s.items) {
      if (!it) continue;
      if ((idxCounts.get(it.id) ?? 0) !== it.indexSlots.length) throw new InvariantError("item n_index mismatch");
    }
    // 4. name arena bounds
    if (s.nameUsed > L.nameArenaBytes) throw new InvariantError("name_used exceeds name_arena_bytes");
    // 5. entity canonical id validity
    for (const e of s.ents) {
      if (!e) continue;
      if (e.name.length > K_NAME_BYTES_PER_ENT) throw new InvariantError("entity name slice exceeds arena");
      const canon = s.ents[e.canonicalId];
      if (!canon || canon.canonicalId !== e.canonicalId) throw new InvariantError("entity canonical_id not active");
    }
    // 6. edges: active endpoints, no duplicates, exact entity degrees
    const seen = new Set<string>();
    const degrees = new Map<number, number>();
    for (const e of s.edges) {
      if (!e) continue;
      if (!s.ents[e.entId] || !s.items[e.itemId]) throw new InvariantError("dangling edge");
      const key = `${e.entId}:${e.itemId}`;
      if (seen.has(key)) throw new InvariantError("duplicate edge");
      seen.add(key);
      degrees.set(e.entId, (degrees.get(e.entId) ?? 0) + 1);
    }
    for (const [entId, ent] of s.ents.entries()) {
      if (!ent) continue;
      if ((degrees.get(entId) ?? 0) !== ent.degree) throw new InvariantError("entity degree mismatch");
    }
    // 7. active items hold pages and index slots; orphan pages and index slots are rejected above
    for (const it of s.items) {
      if (!it) continue;
      if (it.pages.length === 0 || it.indexSlots.length === 0) throw new InvariantError("active item lacks pages");
    }
    // 8. singleton style focus
    if (styleCount > 1) throw new InvariantError("multiple STYLE_FOCUS items");
  }

  // ---------------------------------------------------------------- transactions

  private tx(mutate: () => void): void {
    if (this.txDepth === 0) this.txBackup = structuredClone(this.state);
    this.txDepth++;
    try {
      mutate();
      if (this.config.verifyEveryOp !== false) this.verifyInvariants();
    } catch (err) {
      this.txDepth--;
      if (this.txDepth === 0) {
        this.state = this.txBackup as State;
        this.txBackup = null;
      }
      throw err;
    }
    this.txDepth--;
    if (this.txDepth === 0) this.txBackup = null;
  }

  // ---------------------------------------------------------------- slots

  private freePage(): number {
    const idx = this.state.pages.findIndex((p) => p === null);
    if (idx < 0) throw new BudgetError("page pool exhausted");
    return idx;
  }

  private freeIndex(): number {
    const idx = this.state.index.findIndex((e) => e === null);
    if (idx < 0) throw new BudgetError("index zone exhausted");
    return idx;
  }

  private freeItem(): number {
    const idx = this.state.items.findIndex((it) => it === null);
    if (idx < 0) throw new BudgetError("item table exhausted");
    return idx;
  }

  private freeEdge(): number {
    const idx = this.state.edges.findIndex((e) => e === null);
    if (idx < 0) throw new BudgetError("edge table exhausted");
    return idx;
  }

  private findOrCreateEntity(name: string): number {
    const trimmed = name.trim().toLowerCase().slice(0, K_NAME_BYTES_PER_ENT);
    if (!trimmed) throw new BudgetError("empty entity name");
    const existing = this.state.ents.findIndex((e) => e && e.name === trimmed);
    if (existing >= 0) return existing;
    const slot = this.state.ents.findIndex((e) => e === null);
    if (slot < 0) throw new BudgetError("entity table exhausted");
    if (this.state.nameUsed + trimmed.length > this.layout.nameArenaBytes) {
      throw new BudgetError("name arena exhausted");
    }
    this.state.ents[slot] = { name: trimmed, canonicalId: slot, degree: 0 };
    this.state.nameUsed += trimmed.length;
    return slot;
  }

  private insertEntityEdges(itemId: number, names: string[]): void {
    const limit = this.config.maxEntitiesPerItem ?? 4;
    for (const name of names.slice(0, limit)) {
      let entId: number;
      try {
        entId = this.findOrCreateEntity(name);
      } catch (err) {
        if (err instanceof BudgetError) continue;
        throw err;
      }
      const ent = this.state.ents[entId];
      if (!ent) continue;
      const dup = this.state.edges.some((e) => e && e.entId === entId && e.itemId === itemId);
      if (dup) continue;
      const slot = this.freeEdge();
      this.state.edges[slot] = { entId, itemId };
      ent.degree++;
    }
  }

  // ---------------------------------------------------------------- write path

  put(input: ItemInput): Item {
    const text = input.text.trim();
    if (!text) throw new RangeError("text is empty");
    const tokens = tokenIds(tokenize(text));
    if (tokens.length === 0) throw new RangeError("text has no indexable tokens");
    const src = input.src;
    const kind = input.kind ?? "fact";
    const owner = input.owner ?? (src === "U" ? "user" : src === "T" ? "tool" : "assistant");
    const tier = input.tier ?? (src === "U" ? "durable" : "event");

    const result = this.txWrite(() => {
      if (this.count() > 0 && src !== "U") {
        const locked = this.items().find((it) => it.src === "U" && SRC_RANK[src] < SRC_RANK[it.src] && normalized(it.text) === normalized(text));
        if (locked) throw new SourceLockError(`item ${locked.id} is user-asserted (U) and cannot be rewritten by ${src}`);
      }
      const dup = this.items().find((it) => normalized(it.text) === normalized(text));
      if (dup) {
        if (SRC_RANK[src] < SRC_RANK[dup.src]) {
          throw new SourceLockError(`item ${dup.id} is ${dup.src} and cannot be rewritten by ${src}`);
        }
        if (SRC_RANK[src] > SRC_RANK[dup.src]) {
          // A stronger source promotes the same statement instead of duplicating it.
          dup.src = src;
          dup.owner = owner;
          dup.tier = tier;
          dup.kind = kind;
        }
        dup.hits++;
        dup.lastHit = this.state.turn;
        return dup;
      }
      return this.insertItem({ text, tokens, src, kind, owner, tier, vector: input.vector }, input.entities ?? []);
    });
    return result;
  }

  private txWrite<T>(fn: () => T): T {
    let out: T | undefined;
    this.tx(() => {
      out = fn();
    });
    return out as T;
  }

  private insertItem(
    data: { text: string; tokens: number[]; src: ItemSrc; kind: ItemKind; owner: ItemOwner; tier: ItemTier; vector?: Int8Array },
    entities: string[],
  ): Item {
    const L = this.layout;
    const pagesNeeded = Math.ceil(data.tokens.length / L.pageTokens);
    // Allocate via eviction only when the fixed slots cannot hold the new item.
    this.ensureRoom(pagesNeeded);
    const itemSlot = this.freeItem();
    const pageIds: number[] = [];
    let prev: number | null = null;
    for (let i = 0; i < pagesNeeded; i++) {
      const chunk = data.tokens.slice(i * L.pageTokens, (i + 1) * L.pageTokens);
      const pid = this.freePage();
      this.state.pages[pid] = { next: null, tokens: chunk };
      if (prev !== null) {
        const prevPage = this.state.pages[prev];
        if (prevPage) prevPage.next = pid;
      }
      prev = pid;
      pageIds.push(pid);
    }
    const idxSlot = this.freeIndex();
    const vec = data.vector && data.vector.length === L.dim ? data.vector : embed(data.text, L.dim);
    this.state.index[idxSlot] = { itemId: 0, vec };
    const item: Item = {
      id: itemSlot,
      text: data.text,
      tokens: data.tokens,
      src: data.src,
      owner: data.owner,
      kind: data.kind,
      tier: data.tier,
      created: this.state.turn,
      lastHit: this.state.turn,
      hits: 0,
      pages: pageIds,
      indexSlots: [idxSlot],
    };
    const idx = this.state.index[idxSlot];
    if (idx) idx.itemId = item.id;
    this.state.items[itemSlot] = item;
    this.insertEntityEdges(item.id, entities);
    return item;
  }

  private ensureRoom(pagesNeeded: number): void {
    const lowWater = this.config.lowWater ?? 0.85;
    while (!this.hasRoom(pagesNeeded) || this.pressure() >= lowWater) {
      if (!this.evictOne()) {
        if (this.hasRoom(pagesNeeded) && this.pressure() < lowWater) return;
        throw new BudgetError("store is full and nothing can be evicted");
      }
      if (this.hasRoom(pagesNeeded) && this.pressure() < lowWater) return;
    }
  }

  private hasRoom(pagesNeeded: number): boolean {
    const freePages = this.state.pages.filter((p) => p === null).length;
    const freeIndex = this.state.index.filter((e) => e === null).length;
    const freeItems = this.state.items.filter((it) => it === null).length;
    return pagesNeeded <= freePages && freeIndex >= 1 && freeItems >= 1 && this.state.edges.some((e) => e === null);
  }

  /** Evict the lowest-priority item: trust U > T > A first, then tier, then retention score. */
  evictOne(): boolean {
    const active = this.items();
    if (active.length === 0) return false;
    const scored = active.map((it) => ({
      it,
      srcRank: SRC_RANK[it.src],
      tierRank: TIER_RANK[it.tier],
      score: retentionWeight(it.src, it.tier, it.hits, this.state.turn - it.lastHit),
    }));
    scored.sort((a, b) => a.srcRank - b.srcRank || a.tierRank - b.tierRank || a.score - b.score);
    const victim = scored[0].it;
    return this.evict(victim.id);
  }

  private evict(itemId: number): boolean {
    const slotIndex = this.state.items.findIndex((it) => it && it.id === itemId);
    if (slotIndex < 0) return false;
    const item = this.state.items[slotIndex];
    if (!item) return false;
    for (const p of item.pages) this.state.pages[p] = null;
    for (const s of item.indexSlots) this.state.index[s] = null;
    for (let i = 0; i < this.state.edges.length; i++) {
      const e = this.state.edges[i];
      if (e && e.itemId === itemId) {
        this.state.edges[i] = null;
        const ent = this.state.ents[e.entId];
        if (ent) ent.degree = Math.max(0, ent.degree - 1);
      }
    }
    this.state.items[slotIndex] = null;
    return true;
  }

  /** Drop one item by id through the same transaction/invariant path as writes. */
  remove(itemId: number): boolean {
    return this.txWrite(() => this.evict(itemId));
  }

  /** Supersede an existing item; a lower-trust source cannot overwrite a higher-trust item. */
  supersede(targetId: number, input: ItemInput): Item {
    const existing = this.get(targetId);
    if (!existing) throw new RangeError(`item ${targetId} not found`);
    if (SRC_RANK[input.src] < SRC_RANK[existing.src]) {
      throw new SourceLockError(`item ${targetId} is ${existing.src} and cannot be superseded by ${input.src}`);
    }
    return this.txWrite(() => {
      this.evict(targetId);
      this.state.turn++;
      return this.insertItem(
        {
          text: input.text.trim(),
          tokens: tokenIds(tokenize(input.text)),
          src: input.src,
          kind: input.kind ?? existing.kind,
          owner: input.owner ?? existing.owner,
          tier: input.tier ?? existing.tier,
          vector: input.vector,
        },
        input.entities ?? [],
      );
    });
  }

  /** Advance the logical turn counter; called once per interaction so recency ages. */
  advanceTurn(): void {
    this.state.turn++;
  }

  // ---------------------------------------------------------------- read path

  /** Stored int8 embedding of an item, or null when it has no index slot. */
  indexVector(itemId: number): Int8Array | null {
    const item = this.get(itemId);
    if (!item || item.indexSlots.length === 0) return null;
    return this.state.index[item.indexSlots[0]]?.vec ?? null;
  }

  entitiesOf(itemId: number): string[] {
    const names: string[] = [];
    for (const e of this.state.edges) {
      if (!e || e.itemId !== itemId) continue;
      const ent = this.state.ents[e.entId];
      if (ent) names.push(ent.name);
    }
    return names;
  }

  /** Score every active item against the query, applying one-hop entity diffusion, and return
   * candidates above the relevance floor, capped at `limit`. */
  search(query: string, queryVector?: Int8Array, limit = 48): ScoredHit[] {
    const active = this.items();
    if (active.length === 0) return [];
    const qTokens = tokenize(query);
    if (qTokens.length === 0) return [];
    const qVec = queryVector && queryVector.length === this.layout.dim ? queryVector : embed(query, this.layout.dim);
    const N = active.length;
    const avgLen = active.reduce((sum, it) => sum + it.tokens.length, 0) / N;
    const df = new Map<number, number>();
    for (const it of active) for (const t of new Set(it.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
    const qSet = new Set(tokenIds(qTokens));
    const k1 = 1.2;
    const b = 0.75;
    const lowerQuery = query.toLowerCase();

    const scored = active.map((it) => {
      let bm25 = 0;
      for (const t of qSet) {
        const tf = it.tokens.filter((x) => x === t).length;
        if (tf === 0) continue;
        const n = df.get(t) ?? 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        bm25 += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * it.tokens.length) / avgLen));
      }
      const idx = it.indexSlots.length > 0 ? this.state.index[it.indexSlots[0]] : null;
      const cos = idx ? cosine(qVec, idx.vec) : 0;
      const trust = it.src === "U" ? 1.0 : it.src === "T" ? 0.85 : 0.75;
      const raw = (0.6 * bm25 + 0.4 * cos * 4) * trust;
      return { it, raw, bm25, cos, idx };
    });

    const queryEntities = new Set(
      [...new Set(this.state.ents.filter((e): e is Ent => e !== null).map((e) => e.name))].filter(
        (name) => name.length >= 2 && lowerQuery.includes(name),
      ),
    );
    const diffused = diffuseByEntities(
      scored.map((x) => x.raw),
      scored.map((x) => this.entitiesOf(x.it.id)),
      queryEntities,
      0.15,
    );
    const decorated = scored.map((x, i) => ({ ...x, raw: diffused[i] }));
    const max = Math.max(...decorated.map((s) => s.raw), 0);
    if (max <= 0) return [];
    return decorated
      .filter((x) => x.raw > 0 && (x.bm25 > 0 || x.cos >= 0.3))
      .sort((a, b2) => b2.raw - a.raw)
      .slice(0, limit)
      .map((x) => ({
        id: x.it.id,
        text: x.it.text,
        src: x.it.src,
        tier: x.it.tier,
        tokens: x.it.tokens.length,
        score: x.raw,
        vec: x.idx ? dequantize(x.idx.vec) : new Float32Array(this.layout.dim),
      }));
  }

  /** Run the Ring-0 Log-Det subset selection, then fill until the token budget is spent. */
  trimHits(candidates: ScoredHit[], budgetTokens?: number, k?: number): RecallHit[] {
    if (candidates.length === 0) return [];
    const budget = budgetTokens ?? this.config.readTokenBudget ?? 1200;
    const picked = logDetSelect(candidates.map((c) => ({ vec: c.vec, score: c.score })), k ?? 24);
    const out: RecallHit[] = [];
    let used = 0;
    for (const idx of picked) {
      const c = candidates[idx];
      if (used + c.tokens > budget) continue;
      used += c.tokens;
      const item = this.get(c.id);
      if (item) {
        item.hits++;
        item.lastHit = this.state.turn;
      }
      out.push({ id: c.id, text: c.text, src: c.src, tier: c.tier, score: Number(c.score.toFixed(4)), tokens: c.tokens });
    }
    return out;
  }

  recall(query: string, budgetTokens?: number, queryVector?: Int8Array): RecallHit[] {
    const candidates = this.search(query, queryVector);
    return this.trimHits(candidates, budgetTokens);
  }

  /** Merge near-duplicate items (cosine >= theta) of the same trust level; keeps the longer text. */
  consolidate(theta = 0.92): number {
    return this.txWrite(() => {
      let merged = 0;
      const items = this.items();
      for (let i = 0; i < items.length; i++) {
        const a = items[i];
        const aIdx = a.indexSlots.length > 0 ? this.state.index[a.indexSlots[0]] : null;
        if (!aIdx || !this.get(a.id)) continue;
        for (let j = i + 1; j < items.length; j++) {
          const b = items[j];
          if (b.src !== a.src || !this.get(b.id)) continue;
          const bIdx = b.indexSlots.length > 0 ? this.state.index[b.indexSlots[0]] : null;
          if (!bIdx) continue;
          if (cosine(aIdx.vec, bIdx.vec) < theta) continue;
          const keepA = a.tokens.length >= b.tokens.length ? a : b;
          const drop = keepA === a ? b : a;
          if (this.evict(drop.id)) merged++;
        }
      }
      return merged;
    });
  }

  // ---------------------------------------------------------------- persistence

  toJSON(): Snapshot {
    const state = structuredClone(this.state);
    // Int8Array does not survive JSON as an array; store the bytes explicitly.
    for (const entry of state.index) {
      if (entry) (entry as unknown as { vec: number[] }).vec = Array.from(entry.vec);
    }
    return {
      version: 1,
      layout: this.layout,
      config: this.config,
      state,
    };
  }

  static fromJSON(raw: unknown): MemStore {
    const snap = raw as Partial<Snapshot> | null;
    if (!snap || snap.version !== 1 || !snap.config || !snap.state) throw new RangeError("not a memkernel snapshot");
    const state = snap.state;
    if (
      !Array.isArray(state.items) ||
      !Array.isArray(state.pages) ||
      !Array.isArray(state.index) ||
      !Array.isArray(state.ents) ||
      !Array.isArray(state.edges) ||
      typeof state.nameUsed !== "number" ||
      typeof state.turn !== "number"
    ) {
      throw new RangeError("malformed memkernel snapshot state");
    }
    const store = new MemStore(snap.config);
    const restored = state as unknown as State;
    for (const entry of restored.index) {
      if (entry && !(entry.vec instanceof Int8Array)) entry.vec = Int8Array.from(entry.vec as unknown as number[]);
    }
    store.state = restored;
    store.verifyInvariants();
    return store;
  }
}

function dequantize(vec: Int8Array): Float32Array {
  const out = new Float32Array(vec.length);
  let sum = 0;
  for (let i = 0; i < vec.length; i++) {
    out[i] = vec[i] / 127;
    sum += out[i] * out[i];
  }
  const inv = sum > 0 ? 1 / Math.sqrt(sum) : 0;
  for (let i = 0; i < out.length; i++) out[i] *= inv;
  return out;
}

function normalized(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}
