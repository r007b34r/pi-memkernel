# pi-memkernel

[中文](README.zh-CN.md)

MemKernel ported to a Pi extension. Pi re-reads the full conversation on every turn; this extension keeps a separate project memory with a fixed byte size, so old facts survive compaction and don't have to stay in the context window.

Default store is 128 KB, configurable from 32 KB to 4 MB. Everything is TypeScript, no runtime dependencies, no Python, no C++, no model downloads.

## Install

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

Try it without changing settings:

```bash
pi -e git:github.com/r007b34r/pi-memkernel
```

Restart Pi or run `/reload` after installing.

## What it does

- `memkernel_remember` stores a user fact, rule or preference. It is tagged `U` and survives eviction longer than anything else.
- `memkernel_report` stores tool or subagent output as `T`. It can't overwrite a `U` item.
- `memkernel_recall` searches the store with BM25 plus a character-trigram vector, within a token budget.
- `memkernel_status` shows item count, pressure, byte layout and the snapshot path.

`/memkernel` prints the same status in the TUI.

Hooks:

| Event | Behaviour |
|---|---|
| `session_start` | Loads the project snapshot |
| `before_agent_start` | Recalls against the user prompt, injects a hidden `<memkernel>` message, records the prompt as a `U` event |
| `tool_result` | Records successful tool output as a `T` buffer item |
| `agent_end` | Records assistant text as an `A` buffer item |
| `session_shutdown` | Waits for pending writes |

Recall happens before the current prompt is written, an empty query returns nothing, and recalled hits don't update the hit counter of unrelated items.

## Configuration

| Variable | Default | Meaning |
|---|---:|---|
| `PI_MEMKERNEL_BUDGET_KB` | `128` | Store size in KB, clamped to 32–4096; non-finite values fall back to 128 |
| `PI_MEMKERNEL_READ_TOKENS` | `1200` | Token budget for recalled memory per turn |
| `PI_MEMKERNEL_DIR` | `~/.pi/agent/memkernel` | Snapshot directory |

Snapshots are JSON files. The name is the project path plus a SHA-256 prefix, so `/tmp/a_b` and `/tmp/a/b` get different files. A snapshot that fails to parse is renamed `.corrupt-<timestamp>` and kept; it is not overwritten.

## How it works

### Layout

The store has six fixed zones, sized with the same formula as MemKernel's `compute_layout`:

| Zone | Entry size | At 128 KB |
|---|---|---:|
| Page pool | 4 + 16 × 3 = 52 B | 1,374 pages, 71,448 B |
| Index | 64 + 8 = 72 B | 305 entries, 21,960 B |
| Items | 28 B | 474 slots, 13,272 B |
| Entities | 14 B plus a 15 B name slice | 474 slots, 6,636 B + 7,110 B |
| Edges | 4 B | 1,627 slots, 6,508 B |
| Transaction reserve | scales with capacity, capped at 32 KB | 4,096 B |

At 128 KB the layout uses 131,030 of 131,072 bytes, leaving 42 B of slack. The same formula covers 32 KB (324 pages, 112 item slots) up to 4 MB.

### Trust

Each item has a `src` of `U`, `T` or `A`.

A write whose text matches an existing item:

- with lower trust than the existing item throws `SourceLockError`;
- with higher trust promotes the existing item's source and tier instead of adding a duplicate;
- with the same trust bumps the hit counter.

`supersede(id, input)` rejects a lower-trust replacement. Eviction goes by trust first, then tier (buffer, event, durable, core), then retention score, so a `U` core rule is the last thing to go.

### Invariants and rollback

Every write runs in a transaction. `verifyInvariants()` checks eight things after the mutation; a failure restores the snapshot taken at the start.

1. Zone arrays have the layout's lengths and used bytes stay within the usable budget.
2. Page chains are acyclic and unshared, and token counts match per item.
3. Index slots point to active items, and each item's index count matches its slots.
4. Entity names fit the name arena.
5. Canonical entity ids point to active entities.
6. Edges have active endpoints, no duplicates, and entity degrees match.
7. Active items own pages and index slots; orphan pages and index slots are rejected.
8. At most one `style_focus` item exists.

### Eviction

`retentionWeight(src, tier, hits, age)` uses MemKernel's formula: source (U 1.0, T 0.72, A 0.65) times tier (core 1.6, durable 1.25, event 0.9, buffer 0.45) times hit bonus times recency decay. Eviction runs at 85% pressure or when a new item needs a slot that isn't free. If nothing can be evicted, the write throws `BudgetError` and rolls back.

### Retrieval

BM25 runs over Latin words and CJK unigrams and bigrams, with stopwords dropped. The vector is a hashed character-trigram embedding, L2-normalized, quantized to int8 and stored in the index zone at 64 bytes per entry. The two scores fuse as `0.6 × BM25 + 0.4 × cosine × 4`, multiplied by source trust and peak-normalized with an exponential. Hits under the cutoff or over the token budget are dropped.

## Credits

MemKernel is by [flufy3d](https://github.com/flufy3d) and contributors: https://github.com/flufy3d/MemKernel, MIT licensed. This repo reuses its layout formula, record sizes, trust ring, retention formula and invariants. The original license text is in `LICENSES/MemKernel-MIT.txt`.

## Ported from MemKernel

Ported: `compute_layout`, `default_tx_bytes`, page and record sizes (28-byte item, 14-byte entity, 4-byte edge, 3-byte token), the `U > T > A` rule, the retention formula, the eight invariants, transactional rollback, the fixed byte budget, the per-project store.

Left out: Qwen3-Embedding-0.6B and Qwen3-Reranker-0.6B through llama.cpp (this uses BM25 plus a character-trigram vector instead, which ranks worse on long paraphrased memories), the Ring-0 Log-Det selection math, entity diffusion, the nightly consolidator, and the C++ library with CUDA builds.

## Development

Tests need Bun; type checking needs Node 22+.

```bash
bun install
bun test          # 32 tests
bun run typecheck
```

The tests cover the byte budget under pressure, rollback of an oversized write, trust locking, promotion of a duplicate, eviction priority, empty and unrelated queries, Chinese recall, snapshot round-trips, corrupt snapshot quarantine, and the extension hooks against a stub `ExtensionAPI`.

## License

MIT
