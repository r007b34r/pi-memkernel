// Store tests: byte budget, trust ring, eviction order, rollback, recall and snapshot round-trip.

import { describe, expect, test } from "bun:test";
import {
  BudgetError,
  InvariantError,
  MemStore,
  SourceLockError,
  retentionWeight,
} from "../src/kernel/store";

const small = { capacityBytes: 32 * 1024, verifyEveryOp: true } as const;

describe("MemStore budget", () => {
  test("stays inside the fixed byte budget under pressure", () => {
    const store = new MemStore(small);
    for (let i = 0; i < 400; i++) {
      store.put({ text: `buffer note number ${i} about service config`, src: "A", tier: "buffer" });
      expect(store.usedBytes()).toBeLessThanOrEqual(store.layout.layoutBytes - store.layout.txBytes);
      expect(store.pressure()).toBeLessThanOrEqual(1);
    }
    expect(() => store.verifyInvariants()).not.toThrow();
  });

  test("an oversized single item rolls back without changing the store", () => {
    const store = new MemStore(small);
    store.put({ text: "user says the staging port is 7443", src: "U", tier: "core" });
    const before = store.count();
    const huge = Array.from({ length: 20000 }, (_, i) => `word${i}`).join(" ");
    expect(() => store.put({ text: huge, src: "A", tier: "buffer" })).toThrow(BudgetError);
    expect(store.count()).toBe(before);
    store.verifyInvariants();
  });
});

describe("trust ring U > T > A", () => {
  test("tool output cannot overwrite a user rule with the same text", () => {
    const store = new MemStore(small);
    store.put({ text: "staging port is 7443", src: "U", tier: "core" });
    expect(() => store.put({ text: "staging port is 7443", src: "T", tier: "core" })).toThrow(SourceLockError);
  });

  test("lower-trust supersede is refused, equal-trust succeeds", () => {
    const store = new MemStore(small);
    const rule = store.put({ text: "never force push to main", src: "U", tier: "core" });
    expect(() => store.supersede(rule.id, { text: "force push allowed", src: "T" })).toThrow(SourceLockError);
    const next = store.supersede(rule.id, { text: "never force push to protected branches", src: "U", tier: "core" });
    expect(next.src).toBe("U");
    expect(store.count()).toBe(1);
  });

  test("user core items outlive assistant chatter under eviction", () => {
    const store = new MemStore(small);
    store.put({ text: "the production port must never change from 8443", src: "U", tier: "core" });
    for (let i = 0; i < 200; i++) store.put({ text: `chatter message ${i}`, src: "A", tier: "buffer" });
    const kept = store.items().some((it) => it.src === "U" && it.text.includes("8443"));
    expect(kept).toBe(true);
  });

  test("a later user assertion promotes an existing assistant duplicate", () => {
    const store = new MemStore(small);
    const low = store.put({ text: "backups run at 02:00", src: "A", tier: "buffer" });
    const promoted = store.put({ text: "backups run at 02:00", src: "U", tier: "core" });
    expect(promoted.id).toBe(low.id);
    expect(promoted.src).toBe("U");
    expect(promoted.tier).toBe("core");
  });

  test("aged or hot buffer items still evict before a user core rule", () => {
    const store = new MemStore(small);
    store.put({ text: "production port is 8443 forever", src: "U", tier: "core" });
    for (let i = 0; i < 3000; i++) store.advanceTurn();
    const kept = store.put({ text: "assistant hot chatter about ports", src: "A", tier: "buffer" });
    for (let i = 0; i < 100; i++) store.recall("assistant hot chatter");
    const before = store.count();
    while (store.count() === before && store.evictOne()) {
      // evict until one item is dropped
    }
    expect(store.count()).toBeLessThan(before);
    expect(store.items().some((it) => it.id === kept.id)).toBe(false);
    expect(store.items().some((it) => it.src === "U" && it.tier === "core")).toBe(true);
  });

  test("retention weight orders source and tier", () => {
    expect(retentionWeight("U", "core", 0, 0)).toBeGreaterThan(retentionWeight("T", "core", 0, 0));
    expect(retentionWeight("T", "core", 0, 0)).toBeGreaterThan(retentionWeight("A", "core", 0, 0));
    expect(retentionWeight("U", "core", 0, 0)).toBeGreaterThan(retentionWeight("U", "buffer", 0, 0));
  });
});

describe("recall", () => {
  test("ranks the matching item and reports its source", () => {
    const store = new MemStore(small);
    store.put({ text: "the staging port of svc-auth is 7443", src: "U", tier: "core" });
    store.put({ text: "the build server runs on port 9000", src: "T", tier: "event" });
    const hits = store.recall("which port does svc-auth use", 200);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].text).toContain("7443");
    expect(hits[0].src).toBe("U");
  });

  test("empty or unrelated queries return nothing and do not bump hits", () => {
    const store = new MemStore(small);
    const item = store.put({ text: "staging port is 7443", src: "U", tier: "core" });
    expect(store.recall("??", 200)).toEqual([]);
    expect(store.get(item.id)?.hits).toBe(0);
    const tagged = store.put({ text: "produce delivery schedule", src: "T", tier: "event" });
    expect(store.recall("zebra penguin", 200).some((h) => h.id === tagged.id)).toBe(false);
  });

  test("respects the token budget", () => {
    const store = new MemStore(small);
    for (let i = 0; i < 10; i++) {
      store.put({ text: `config value ${i} for the database connection timeout`, src: "T", tier: "event" });
    }
    let used = 0;
    for (const hit of store.recall("database connection timeout", 12)) used += hit.tokens;
    expect(used).toBeLessThanOrEqual(12);
  });
});

describe("中文 memory", () => {
  test("recalls Chinese text stored as a user fact", () => {
    const store = new MemStore(small);
    store.put({ text: "生产环境的数据库端口是 8443", src: "U", tier: "core" });
    store.put({ text: "部署脚本放在 scripts 目录下", src: "T", tier: "event" });
    const hits = store.recall("数据库端口是多少", 200);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].text).toContain("8443");
  });

  test("Chinese tokens are CJK unigrams and bigrams", () => {
    const store = new MemStore(small);
    const item = store.put({ text: "缓存失效时间是五分钟", src: "U", tier: "durable" });
    expect(item.tokens.length).toBeGreaterThan(3);
  });
});

describe("persistence", () => {
  test("snapshot round-trips items and trust levels", () => {
    const store = new MemStore(small);
    store.put({ text: "deploy uses the staging cluster", src: "U", tier: "core", entities: ["deploy"] });
    store.put({ text: "subagent found a failing test", src: "T", tier: "event" });
    const copy = MemStore.fromJSON(JSON.parse(JSON.stringify(store.toJSON())));
    expect(copy.count()).toBe(store.count());
    expect(copy.items().find((it) => it.src === "U")?.text).toBe("deploy uses the staging cluster");
    expect(copy.recall("staging cluster").length).toBeGreaterThan(0);
  });

  test("rejects a snapshot that is not a memkernel file", () => {
    expect(() => MemStore.fromJSON({ hello: "world" })).toThrow(RangeError);
    expect(() =>
      MemStore.fromJSON({ version: 1, config: small, state: { items: [], pages: [], index: [], ents: [], edges: [], nameUsed: 0, turn: 0 } }),
    ).toThrow();
  });

  test("invariants catch a corrupted page chain", () => {
    const store = new MemStore(small);
    store.put({ text: "alpha beta gamma delta", src: "U", tier: "core" });
    const snap = store.toJSON();
    const state = snap.state as { pages: Array<{ next: number | null; tokens: number[] } | null> };
    const firstPage = state.pages.findIndex((p) => p !== null);
    expect(firstPage).toBeGreaterThanOrEqual(0);
    const store2 = MemStore.fromJSON(snap);
    expect(() => store2.verifyInvariants()).not.toThrow();
    if (state.pages[firstPage]) state.pages[firstPage].next = firstPage;
    expect(() => MemStore.fromJSON(snap)).toThrow(InvariantError);
  });
});
