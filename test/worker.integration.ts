// Run with bun test/worker.integration.ts after installing the upstream wheel and weights.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { safe } from "../src/index.ts";
import { parseOptions } from "../src/options.ts";
import { MemKernelClient, projectId, serviceConfigFromEnv } from "../src/service.ts";

const dir = await mkdtemp(join(tmpdir(), "pi-memory-test-"));
const cfg = serviceConfigFromEnv({ ...process.env, MEMKERNEL_DATA_DIR: dir }, parseOptions({ backend: "local" }));
const id = projectId(dir);
assert.ok(cfg.localPython);
const seed = spawnSync(cfg.localPython, ["-I", "-B", "-c", `
from memkernel.serve import MemoryService
from memkernel.config import MemKernelConfig
import sys
service = MemoryService(MemKernelConfig.from_preset(), sys.argv[1])
project = service.project(sys.argv[2])
project.session.store.write_item('staging port: 7443')
project.session.store.write_item('password=example')
project.session.store.write_item('build log', src='T', owner='tool')
project._save()
service.close()
`, dir, id], {timeout: 30000});
assert.equal(seed.status, 0, seed.stderr?.toString());
const accept = (text: string) => safe(text, 400);
const client = await MemKernelClient.connect(cfg);
try {
  assert.deepEqual(await client.migrate(id, "check", accept), {total:3, eligible:1, skipped:2});
  const imported = await client.migrate(id, "apply", accept);
  assert.ok("imported" in imported && imported.imported === 1);
  assert.ok((await readFile(join(dir,"curated", imported.backup))).length > 0);
  const hits = await client.recall(id, "staging port");
  assert.equal(hits.items[0]?.text, "staging port: 7443");
  await client.migrate(id, "rollback", accept);
  assert.equal((await client.state(id)).items, 0);
  await client.migrate(id, "apply", accept);
  await Promise.all([client.ingestTurn(id, "language: French", ""), client.ingestReport(id, "test", "status: pass")]);
  await assert.rejects(client.migrate(id, "rollback", accept), /later writes/);
  assert.equal((await client.state(id)).items, 3);
} finally { await client.close(); }
const reopened = await MemKernelClient.connect(cfg);
try { assert.equal((await reopened.state(id)).items, 3); }
finally { await reopened.close(); }
console.log("PASS: upstream snapshot, filtered migration, backup, rollback, concurrent writes, reopen");
