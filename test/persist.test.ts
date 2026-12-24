// Persistence tests: distinct project paths get distinct files and corrupt snapshots are quarantined.

import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadStore, saveStore, storePath } from "../src/kernel/persist";
import { MemStore } from "../src/kernel/store";

const config = { capacityBytes: 32 * 1024 } as const;

describe("project snapshots", () => {
  test("paths that differ only by separator or underscore do not share a file", () => {
    const a = storePath("/tmp/a_b");
    const b = storePath("/tmp/a/b");
    expect(a).not.toBe(b);
  });

  test("a long shared suffix still produces distinct files", () => {
    const tail = "x".repeat(90);
    expect(storePath(`/one/${tail}`)).not.toBe(storePath(`/two/${tail}`));
  });

  test("save then load keeps the items", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pmk-data-"));
    process.env.PI_MEMKERNEL_DIR = dir;
    const cwd = await mkdtemp(join(tmpdir(), "pmk-proj-"));
    const store = new MemStore(config);
    store.put({ text: "the staging port is 7443", src: "U", tier: "core" });
    await saveStore(cwd, store);
    const loaded = await loadStore(cwd, config);
    expect(loaded.count()).toBe(1);
    expect(loaded.recall("staging port")[0].text).toContain("7443");
  });

  test("a corrupt snapshot is quarantined instead of overwritten", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pmk-data-"));
    process.env.PI_MEMKERNEL_DIR = dir;
    const cwd = await mkdtemp(join(tmpdir(), "pmk-proj-"));
    const file = storePath(cwd);
    await writeFile(file, "{ not json", "utf8");
    const store = await loadStore(cwd, config);
    expect(store.count()).toBe(0);
    const files = await readdir(dirname(file));
    expect(files.some((name) => name.includes(".corrupt-"))).toBe(true);
    expect(files.some((name) => name.endsWith(".json"))).toBe(false);
  });

  test("changing the budget keeps the saved store instead of dropping it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pmk-data-"));
    process.env.PI_MEMKERNEL_DIR = dir;
    const cwd = await mkdtemp(join(tmpdir(), "pmk-proj-"));
    const store = new MemStore(config);
    store.put({ text: "the release branch is release/2.0", src: "U", tier: "core" });
    await saveStore(cwd, store);
    const loaded = await loadStore(cwd, { capacityBytes: 128 * 1024 });
    expect(loaded.count()).toBe(1);
  });
});
