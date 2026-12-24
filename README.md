# pi-memkernel

**English** · [中文](README.zh-CN.md)

MemKernel's fixed-byte memory kernel, ported into a [Pi](https://pi.dev) coding agent extension.

Pi keeps every conversation in the context window and re-reads it on every turn. `pi-memkernel` gives the agent a separate, fixed-size project memory instead: a 128 KB store with a five-zone byte layout, a `U > T > A` trust ring, eviction under pressure, transactional writes and eight physical invariants. Everything is plain TypeScript with no runtime dependencies, no Python, no C++ and no model downloads.

```
128 KB default budget · 32 KB–4 MB configurable · per-project snapshot · zero runtime dependencies
```

## Install

From git:

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

Try it for one invocation without changing your settings:

```bash
pi -e git:github.com/r007b34r/pi-memkernel
```

Restart Pi or run `/reload` afterwards. The extension loads from `pi.extensions` in `package.json` and registers four tools, one command and four lifecycle hooks.

## What it changes

| Without it | With `pi-memkernel` |
|---|---|
| Old facts leave the window after compaction | Durable facts live in a byte-bounded store, recalled by relevance |
| Tool output and user rules mix in one transcript | `U > T > A` trust ring: tool output can never overwrite a user rule |
| Memory grows without bound | Fixed byte budget; low-retention items are evicted under pressure |
| New session means explaining everything again | Per-project snapshot reloads automatically on `session_start` |

## Configuration

| Variable | Default | Meaning |
|---|---:|---|
| `PI_MEMKERNEL_BUDGET_KB` | `128` | Fixed byte budget of the store, clamped to 32–4096 KB (non-finite values fall back to 128) |
| `PI_MEMKERNEL_READ_TOKENS` | `1200` | Token budget for recalled memory per turn |
| `PI_MEMKERNEL_DIR` | `~/.pi/agent/memkernel` | Where per-project snapshots live |

Snapshots are JSON files named from the project path plus a SHA-256 prefix, so two paths that differ only by separator or underscore never share a file. A snapshot that fails to parse is renamed with a `.corrupt-<timestamp>` suffix instead of being overwritten.

## Tools

| Tool | Trust | Description |
|---|---|---|
| `memkernel_recall` | read | Hybrid BM25 + character-trigram cosine recall under a token budget |
| `memkernel_remember` | `U` | Store a user fact, rule or preference (`core`, `durable`, `event`, `buffer`) |
| `memkernel_report` | `T` | Store tool or subagent evidence; never overwrites a user rule |
| `memkernel_status` | read | Item count, pressure, byte layout and snapshot path |

`/memkernel` prints the same status in the TUI.

## Hooks

| Event | Behaviour |
|---|---|
| `session_start` | Loads the project store from disk |
| `before_agent_start` | Recalls against the user prompt, injects a hidden `<memkernel>` custom message, records the prompt as a `U` event |
| `tool_result` | Records successful tool output as a `T` buffer item |
| `agent_end` | Records assistant text as an `A` buffer item |
| `session_shutdown` | Waits for pending snapshot writes |

Recalled memory is injected as a custom message with `display: false`, so it reaches the model without cluttering the transcript. Recall runs before the current prompt is written to the store, and an empty query returns no hits.

## Architecture

```
before_agent_start ──► recall(query) ──► <memkernel> message
        │
        └──► record prompt [U] ──┐
tool_result ──► record output [T] ─┼─► MemStore (fixed-byte five-zone layout)
agent_end   ──► record reply  [A] ─┘        │
                                           ├─ trust ring U > T > A
                                           ├─ 8 invariants, tx rollback
                                           └─ snapshot ~/.pi/agent/memkernel/<project>.json
```

### Five-zone layout

`capacityBytes` is split into six fixed zones — the same sizing formula as MemKernel's `compute_layout`:

| Zone | Entry | 128 KB instance |
|---|---|---:|
| Page pool | `4 + pageTokens × 3` bytes (16 tokens = 52 B) | 1,374 pages / 71,448 B |
| Index | `dim + 8` bytes (64-dim int8 vector) | 305 entries / 21,960 B |
| Items | 28-byte record | 474 slots / 13,272 B |
| Entities | 14-byte record + 15-byte name arena each | 474 / 6,636 B + 7,110 B |
| Edges | 4-byte record | 1,627 / 6,508 B |
| Transaction reserve | scales with capacity, capped at 32 KB | 4,096 B |

At 128 KB the layout occupies 131,030 of 131,072 bytes with 42 bytes of slack. The same formula holds from 32 KB (324 pages, 112 items) to 4 MB.

### Trust ring `U > T > A`

Every item carries a `src` tag: `U` (user-asserted), `T` (tool/subagent output) or `A` (assistant chatter).

- A lower-trust write with the same text as a higher-trust item is rejected with `SourceLockError`.
- A higher-trust write promotes the existing item instead of duplicating it.
- `supersede(id, input)` refuses lower-trust replacements.
- Eviction picks victims by trust, then by tier (`buffer` < `event` < `durable` < `core`), then by retention score — so a user `core` rule outlives aged or frequently recalled buffer items.

### Invariants and transactions

Every write runs inside a transaction. After the mutation, `verifyInvariants()` checks eight conditions; a failure rolls the store back to the snapshot taken at transaction start.

1. Byte budget and zone array sizes match the layout, and used bytes stay within the usable budget.
2. Page chains are acyclic and unshared, with exact token counts per item.
3. Index slots point to active items and each item's index count matches.
4. Entity names stay inside the name arena.
5. Canonical entity ids reference active entities.
6. Edges reference active endpoints, have no duplicates, and entity degrees match.
7. Active items own pages and index slots; orphan pages and index slots are rejected.
8. At most one `style_focus` item exists.

### Eviction and retention

`retentionWeight(src, tier, hits, age)` follows MemKernel's formula: source weight (`U` 1.0, `T` 0.72, `A` 0.65) × tier weight (`core` 1.6, `durable` 1.25, `event` 0.9, `buffer` 0.45) × hit bonus × recency decay. Eviction runs when pressure reaches the 85% low-water mark or when fixed slots are needed for a new item. If nothing can be evicted and the item cannot fit, the write throws `BudgetError` and rolls back.

### Retrieval

- **Lexical**: BM25 over Latin words and CJK unigrams/bigrams. Stopwords are dropped; Chinese text is tokenized without needing a segmenter.
- **Vector**: a hashed character-trigram embedding, L2-normalized, quantized to int8 and stored in the index zone (64 bytes per entry by default).
- **Fusion**: `0.6 × BM25 + 0.4 × cosine × 4`, weighted by source trust, peak-normalized with an exponential; hits below the cutoff and hits exceeding the token budget are dropped. Empty or non-matching queries return nothing and do not bump hit counts.

## What is ported, what is not

Ported from [MemKernel](https://github.com/flufy3d/MemKernel):

- `compute_layout`, `default_tx_bytes`, page/item/entity/edge sizing.
- The 28-byte item, 14-byte entity, 4-byte edge record sizes and 3-byte token slots.
- The `U > T > A` trust ring and retention weight formula.
- The eight invariants and transactional rollback.
- The commitment to a fixed byte budget and a per-project store.

Not ported:

- Qwen3-Embedding-0.6B and Qwen3-Reranker-0.6B via llama.cpp. Retrieval here uses BM25 plus a hashed character-trigram vector instead of a 0.6B embedding model, so ranking on long paraphrased memories is weaker.
- The Ring-0 Log-Det selection math, entity diffusion and the nightly consolidator.
- The C++ native library, CUDA backends and prebuilt wheels.

## Development

Requires Bun (tests) and Node 22+ for type checking.

```bash
bun install
bun test          # 32 tests: layout, store, trust, eviction, recall, persistence, extension
bun run typecheck
```

Tests cover the byte budget under pressure, rollback of oversized writes, trust locking, promotion of lower-trust duplicates, eviction priority, empty/unrelated queries, Chinese recall, snapshot round-trips, corrupt snapshot quarantine and the extension hooks against a stub `ExtensionAPI`.

## License

MIT
