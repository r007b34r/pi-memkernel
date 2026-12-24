// Layout tests: the five-zone budget must match MemKernel's compute_layout for every preset size.

import { describe, expect, test } from "bun:test";
import {
  computeLayout,
  defaultTxBytes,
  K_DEFAULT_PAGE_TOKENS,
  K_INDEX_META_BYTES,
  K_MIN_CAPACITY_BYTES,
  K_PAGE_HEADER_BYTES,
  K_TOKEN_BYTES,
} from "../src/kernel/layout";

describe("computeLayout", () => {
  test("default 128 KB layout fits its budget", () => {
    const layout = computeLayout({ capacityBytes: 128 * 1024 });
    expect(layout.pageTokens).toBe(K_DEFAULT_PAGE_TOKENS);
    expect(layout.pageBytes).toBe(K_PAGE_HEADER_BYTES + K_DEFAULT_PAGE_TOKENS * K_TOKEN_BYTES);
    expect(layout.indexEntryBytes).toBe(layout.dim + K_INDEX_META_BYTES);
    expect(layout.layoutBytes).toBeLessThanOrEqual(layout.capacityBytes);
    expect(layout.slackBytes).toBe(layout.capacityBytes - layout.layoutBytes);
    expect(layout.P).toBeGreaterThanOrEqual(8);
    expect(layout.M).toBeGreaterThanOrEqual(24);
  });

  test("every preset from 32 KB to 4 MB fits", () => {
    for (const kb of [32, 64, 128, 512, 1024, 4096]) {
      const layout = computeLayout({ capacityBytes: kb * 1024 });
      expect(layout.layoutBytes).toBeLessThanOrEqual(layout.capacityBytes);
      expect(layout.P).toBeGreaterThan(0);
      expect(layout.I).toBeGreaterThan(0);
    }
  });

  test("below the 32 KB minimum is rejected", () => {
    expect(() => computeLayout({ capacityBytes: K_MIN_CAPACITY_BYTES - 1 })).toThrow(RangeError);
  });

  test("default tx reserve scales and is capped at 32 KB", () => {
    expect(defaultTxBytes(32768)).toBe(2816);
    expect(defaultTxBytes(65536)).toBe(2816);
    expect(defaultTxBytes(128 * 1024)).toBe(4096);
    expect(defaultTxBytes(4 * 1024 * 1024)).toBe(32768);
  });
});
