// On-disk snapshots for the memory store: one file per project under the Pi agent directory.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MemStore, type StoreConfig } from "./store";

export function dataDir(): string {
  const env = process.env.PI_MEMKERNEL_DIR?.trim();
  if (env) return resolve(env.replace(/^~(?=$|\/)/, homedir()));
  return join(homedir(), ".pi", "agent", "memkernel");
}

function projectSlug(cwd: string): string {
  const normalized = resolve(cwd).replace(/[^A-Za-z0-9._-]+/g, "_");
  return normalized.slice(-80) || "default";
}

export function storePath(cwd: string): string {
  return join(dataDir(), `${projectSlug(cwd)}.json`);
}

export async function loadStore(cwd: string, config: StoreConfig): Promise<MemStore> {
  const file = storePath(cwd);
  try {
    const raw = JSON.parse(await readFile(file, "utf8"));
    const store = MemStore.fromJSON(raw);
    // A project can shrink its budget; keep the saved config only when it still fits.
    if (store.layout.capacityBytes === config.capacityBytes) return store;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return new MemStore(config);
}

export async function saveStore(cwd: string, store: MemStore): Promise<void> {
  const file = storePath(cwd);
  await mkdir(dataDir(), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(store.toJSON()), "utf8");
  await rename(tmp, file);
}
