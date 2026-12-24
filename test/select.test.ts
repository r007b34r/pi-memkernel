// Ring-0 selection, entity diffusion, consolidation and dimension-aware layout tests.

import { describe, expect, test } from "bun:test";
import { computeLayout } from "../src/kernel/layout";
import { diffuseByEntities, logDetSelect, normalizeRelevance } from "../src/kernel/select";
import { MemStore } from "../src/kernel/store";

const small = { capacityBytes: 32 * 1024, verifyEveryOp: true } as const;

describe("normalizeRelevance", () => {
  test("peak is 1 and lower scores decay", () => {
    const a = normalizeRelevance([4, 2, 0], 0.5);
    expect(a[0]).toBeCloseTo(1, 6);
    expect(a[1]).toBeLessThan(a[0]);
    expect(a[1]).toBeGreaterThan(a[2]);
    expect(a[2]).toBeGreaterThan(0);
    expect(a[2]).toBeLessThan(0.01);
  });
});

describe("logDetSelect", () => {
  test("picks a distinct direction before a near-duplicate of the top item", () => {
    const dup = Float32Array.from([1, 0, 0, 0]);
    const other = Float32Array.from([0, 1, 0, 0]);
    const picked = logDetSelect(
      [
        { vec: dup, score: 10 },
        { vec: dup, score: 9 },
        { vec: other, score: 4 },
      ],
      3,
    );
    expect(picked[0]).toBe(0);
    expect(picked[1]).toBe(2);
    expect(picked.length).toBe(2);
  });

  test("stops when every remaining vector lies in the selected span", () => {
    const v = Float32Array.from([1, 0, 0, 0]);
    expect(logDetSelect([{ vec: v, score: 1 }, { vec: v, score: 0.5 }], 2)).toEqual([0]);
  });

  test("returns nothing for an empty candidate list", () => {
    expect(logDetSelect([], 5)).toEqual([]);
  });
});

describe("diffuseByEntities", () => {
  test("boosts items sharing a query entity", () => {
    const out = diffuseByEntities([1, 2], [["deploy"], ["other"]], new Set(["deploy"]), 0.5);
    expect(out[0]).toBeGreaterThan(1);
    expect(out[1]).toBe(2);
  });
});

describe("store search and recall", () => {
  test("entity diffusion ranks the entity-bearing item first", () => {
    const store = new MemStore(small);
    store.put({ text: "the auth service listens on 7443", src: "U", tier: "core", entities: ["auth"] });
    store.put({ text: "the random note mentions auth once", src: "A", tier: "buffer" });
    const hits = store.search("what port does auth use");
    expect(hits[0].text).toContain("7443");
  });

  test("consolidate merges near-identical items of the same trust", () => {
    const store = new MemStore(small);
    store.put({ text: "staging port is 7443", src: "U", tier: "core" });
    store.put({ text: "staging port is 7443!", src: "U", tier: "core" });
    store.put({ text: "release branch is release/2.0", src: "U", tier: "core" });
    const before = store.count();
    const merged = store.consolidate(0.9);
    expect(merged).toBeGreaterThanOrEqual(1);
    expect(store.count()).toBeLessThan(before);
    expect(store.items().some((it) => it.text.includes("7443"))).toBe(true);
  });

  test("consolidate keeps different trust levels apart", () => {
    const store = new MemStore(small);
    store.put({ text: "staging port is 7443", src: "U", tier: "core" });
    store.put({ text: "staging port is 7443.", src: "T", tier: "event" });
    expect(store.count()).toBe(2);
    expect(store.consolidate(0.9)).toBe(0);
    expect(store.count()).toBe(2);
  });
});

describe("dimension-aware layout", () => {
  test("a larger embedding dimension keeps the index zone share and fits the budget", () => {
    const base = computeLayout({ capacityBytes: 128 * 1024, dim: 64 });
    const wide = computeLayout({ capacityBytes: 128 * 1024, dim: 256 });
    expect(wide.layoutBytes).toBeLessThanOrEqual(wide.capacityBytes);
    expect(wide.indexBytes).toBeLessThanOrEqual(base.indexBytes);
    expect(wide.I).toBeLessThan(base.I);
    expect(wide.I).toBeGreaterThanOrEqual(16);
  });

  test("store accepts a precomputed vector of the right dimension", () => {
    const store = new MemStore({ capacityBytes: 32 * 1024, dim: 32 });
    const vec = new Int8Array(32);
    vec[0] = 127;
    const item = store.put({ text: "custom vector item", src: "U", tier: "core", vector: vec });
    expect(store.search("custom vector").some((h) => h.id === item.id)).toBe(true);
  });
});
