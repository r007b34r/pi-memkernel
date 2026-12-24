// On-disk snapshots for the memory store: one file per project under the Pi agent directory.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MemStore, type StoreConfig } from "./store";

export function dataDir(): string {
  const env = process.env.PI_MEMKERNEL_DIR?.trim();
  if (env) return resolve(env.replace(/^~(?=$|\/)/, homedir()));
  return join(homedir(), ".pi", "agent", "memkernel");
}

/** Stable per-project file name: readable tail plus a hash of the full resolved path. */
function projectSlug(cwd: string): string {
  const resolved = resolve(cwd);
  const tail = resolved.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-60) || "project";
  const hash = createHash("sha256").update(resolved).digest("hex").slice(0, 10);
  return `${tail}-${hash}`;
}

export function storePath(cwd: string): string {
  return join(dataDir(), `${projectSlug(cwd)}.json`);
}

export async function loadStore(cwd: string, config: StoreConfig): Promise<MemStore> {
  const file = storePath(cwd);
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    return MemStore.fromJSON(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new MemStore(config);
    // Never overwrite an unreadable snapshot with a fresh empty store: keep it for inspection.
    const quarantine = `${file}.corrupt-${Date.now()}`;
    await rename(file, quarantine).catch(() => undefined);
    return new MemStore(config);
  }
}

export async function saveStore(cwd: string, store: MemStore): Promise<void> {
  const file = storePath(cwd);
  await mkdir(dataDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(store.toJSON()), "utf8");
  await rename(tmp, file);
}
