# pi-memkernel

[中文](README.zh-CN.md)

MemKernel ported to a Pi extension. Pi re-reads the full conversation on every turn; this extension keeps a separate project memory with a fixed byte size, so old facts survive compaction and don't have to stay in the context window.

Default store is 128 KB, configurable from 32 KB to 4 MB. Pure TypeScript with no npm dependencies at runtime. Embedding and reranking can come from a local llama.cpp, Ollama or OpenAI-compatible HTTP endpoint; with no endpoint configured it falls back to a built-in hashed character-trigram embedder.

## Install

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

Try it without changing settings:

```bash
pi -e git:github.com/r007b34r/pi-memkernel
```

Restart Pi or run `/reload` after installing.

## Configuration

| Variable | Default | Meaning |
|---|---:|---|
| `PI_MEMKERNEL_BUDGET_KB` | `128` | Store size in KB, clamped to 32–4096; non-finite values fall back to 128 |
| `PI_MEMKERNEL_READ_TOKENS` | `1200` | Token budget for recalled memory per turn |
| `PI_MEMKERNEL_DIR` | `~/.pi/agent/memkernel` | Snapshot directory |
| `PI_MEMKERNEL_EMBED_URL` | unset | OpenAI-compatible base URL, e.g. `http://127.0.0.1:11434/v1` (Ollama) or a llama.cpp server |
| `PI_MEMKERNEL_EMBED_MODEL` | unset | Model name sent to `/embeddings` |
| `PI_MEMKERNEL_EMBED_DIM` | `64` hash, `256` HTTP | Matryoshka truncation dimension, 32–1024 |
| `PI_MEMKERNEL_EMBED_KEY` | unset | Bearer token for the embedding endpoint |
| `PI_MEMKERNEL_RERANK_URL` | unset | Reranker base URL, calls `/rerank` |
| `PI_MEMKERNEL_RERANK_MODEL` | unset | Model name sent to `/rerank` |
| `PI_MEMKERNEL_RERANK_KEY` | unset | Bearer token for the reranker endpoint |
| `PI_MEMKERNEL_EXTRACT_URL` | unset | OpenAI-compatible chat base URL used to extract facts after each turn |
| `PI_MEMKERNEL_EXTRACT_MODEL` | unset | Extraction model name |
| `PI_MEMKERNEL_EXTRACT_KEY` | unset | Bearer token for the extraction model |
| `PI_MEMKERNEL_LOCAL_LLAMA` | enabled | Set to `0` to stop the automatic llama-server children |
| `PI_MEMKERNEL_MODEL_DIR` | `~/.cache/memkernel/models`, `~/models/memkernel`, `data/models` | Where the two GGUF files are looked up |

Setting `PI_MEMKERNEL_EMBED_URL` and `PI_MEMKERNEL_EMBED_MODEL` switches the index to real embeddings. Qwen3-Embedding-0.6B returns 1024 dimensions; `PI_MEMKERNEL_EMBED_DIM=256` truncates and renormalizes, which Qwen3 supports natively. A request that fails or times out falls back to the hash vector for that text, so a dead endpoint never breaks a turn.

The reranker takes the fused candidate list, calls `/rerank` with TEI-style `{results:[{index,score}]}`, and blends `0.5 × normalized score + 0.5 × sigmoid(rerank)`. If it fails, the order stays as it was.

## Tools

- `memkernel_remember` stores a user fact, rule or preference. It is tagged `U` and survives eviction longer than anything else.
- `memkernel_report` stores tool or subagent output as `T`. It can't overwrite a `U` item.
- `memkernel_recall` searches the store with BM25 plus embeddings, then runs Log-Det selection and optional reranking within the token budget.
- `memkernel_status` shows item count, pressure, byte layout, the active embedder/reranker and the snapshot path.

`/memkernel` prints the same status in the TUI.

Hooks:

| Event | Behaviour |
|---|---|
| `session_start` | Loads the project snapshot |
| `before_agent_start` | Recalls against the user prompt, injects a hidden `<memkernel>` message, records the prompt as a `U` event |
| `tool_result` | Records successful tool output as a `T` buffer item |
| `agent_end` | Records assistant text as an `A` buffer item, then runs consolidation if 20 turns passed and pressure is at the low-water mark |
| `session_shutdown` | Waits for pending writes |

Recall happens before the current prompt is written, an empty query returns nothing, and recalled hits don't update the hit counter of unrelated items.

## How it works

### Layout

The store has six fixed zones, sized with the same formula as MemKernel's `compute_layout`:

| Zone | Entry size | At 128 KB, dim 64 |
|---|---|---:|
| Page pool | 4 + 16 × 3 = 52 B | 1,374 pages, 71,448 B |
| Index | dim + 8 = 72 B | 305 entries, 21,960 B |
| Items | 28 B | 474 slots, 13,272 B |
| Entities | 14 B plus a 15 B name slice | 474 slots, 6,636 B + 7,110 B |
| Edges | 4 B | 1,627 slots, 6,508 B |
| Transaction reserve | scales with capacity, capped at 32 KB | 4,096 B |

At 128 KB the layout uses 131,030 of 131,072 bytes, leaving 42 B of slack. The index zone keeps a fixed byte share: with `dim=256` it holds 83 slots of 264 B instead of 305 of 72 B, so a 0.6B model's embeddings still fit the same budget. The same formula covers 32 KB (324 pages, 112 item slots) up to 4 MB.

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

1. **Score**: BM25 over Latin words and CJK unigrams and bigrams, plus cosine between the query vector and the item's int8 vector, fused as `0.6 × BM25 + 0.4 × cosine × 4` and multiplied by source trust.
2. **Entity diffusion**: entity names in the query boost items that share those entities by one hop (+0.15 per shared entity).
3. **Ring-0 Log-Det selection**: take the top 48 candidates, peak-normalize their scores as `exp((s - s_max) / 0.5)`, and greedily pick vectors that maximize `log(1 + a_j × ‖r_j‖²)`, where `r_j` is the candidate's residual against the already selected span. Near-duplicate memories don't crowd out distinct ones. At most 24 items are selected.
4. **Reranking**: if a reranker endpoint is configured, its scores blend with the fused score.
5. **Budget**: fill in pick order until the token budget is spent.

### Consolidation

When 20 turns have passed since the last run and pressure is at the low-water mark, `consolidate()` merges items with cosine ≥ 0.92 and the same trust level, keeping the one with more tokens. Cross-trust items are never merged.

## Fact extraction

With `PI_MEMKERNEL_EXTRACT_URL` and `PI_MEMKERNEL_EXTRACT_MODEL` set, each turn is sent to the chat model with a JSON-only prompt and the raw turn is not stored. The reply is parsed into `add` / `supersede` facts; full-width quotes from the model are normalized first. Before a fact reaches the store:

- every port, path and error code in the fact must appear in the source turn, otherwise the fact is dropped;
- any four-digit year must be within ±5 years of the current year;
- user-turn facts are written as `U`, tool facts as `T`, and a lower-trust supersede is rejected by the store;
- entities returned with a fact create entity-table entries and item edges, so later queries get one-hop entity diffusion.

An invalid JSON reply increments the write-error counter and is reported in `memkernel_status`. After 20 turns under low-water pressure, consolidation asks the model to merge near-duplicate clusters (cosine ≥ 0.88, same trust) into one statement; without an extraction model it falls back to the deterministic cosine merge.

## Backends

Ported from MemKernel: `compute_layout`, `default_tx_bytes`, record sizes (28-byte item, 14-byte entity, 4-byte edge, 3-byte token), the `U > T > A` rule, the retention formula, the eight invariants, transactional rollback, the fixed byte budget, per-project stores, the Log-Det selection stage, entity diffusion, consolidation, LLM fact extraction with calendar-anchor and literal provenance checks, and the embedding/reranking split.

Model runtime: when the two Qwen3 GGUF files are present in a model directory, the extension starts its own llama-server processes on free loopback ports when a session starts and stops them on shutdown, so no HTTP variables need to be set. Explicit `PI_MEMKERNEL_EMBED_*` / `PI_MEMKERNEL_RERANK_*` variables override the local servers; `PI_MEMKERNEL_LOCAL_LLAMA=0` disables auto-start.

## Local Qwen3 models with llama.cpp

The upstream MemKernel runs Qwen3-Embedding-0.6B and Qwen3-Reranker-0.6B in-process. Here the same two GGUF files run behind llama.cpp's HTTP server.

```bash
mkdir -p ~/models/memkernel && cd ~/models/memkernel
curl -L -o Qwen3-Embedding-0.6B-Q8_0.gguf \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf
curl -L -o qwen3-reranker-0.6b-q8_0.gguf \
  https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/resolve/main/qwen3-reranker-0.6b-q8_0.gguf

llama-server -m Qwen3-Embedding-0.6B-Q8_0.gguf --embeddings --host 127.0.0.1 --port 8081 -c 4096 -a qwen3-embedding-0.6b -ngl 99 &
llama-server -m qwen3-reranker-0.6b-q8_0.gguf --reranking --host 127.0.0.1 --port 8082 -c 4096 -a qwen3-reranker-0.6b -ngl 99 &
```

Or run `scripts/start-models.sh` with the model directory. Then start Pi with:

```bash
export PI_MEMKERNEL_EMBED_URL=http://127.0.0.1:8081/v1
export PI_MEMKERNEL_EMBED_MODEL=qwen3-embedding-0.6b
export PI_MEMKERNEL_EMBED_DIM=256
export PI_MEMKERNEL_RERANK_URL=http://127.0.0.1:8082/v1
export PI_MEMKERNEL_RERANK_MODEL=qwen3-reranker-0.6b
```

The reranker reads both `score` and llama.cpp's `relevance_score` field. `PI_MEMKERNEL_EMBED_DIM=1024` keeps the full Qwen3 vector, at the cost of fewer index slots in the fixed budget (21 at 128 KB; 83 at 256).

## Development

Tests need Bun; type checking needs Node 22+.

```bash
bun install
bun test          # 64 tests
bun run typecheck
```

The tests cover the byte budget under pressure, rollback of an oversized write, trust locking, promotion of a duplicate, eviction priority, Log-Det selection, entity diffusion, consolidation, empty and unrelated queries, Chinese recall, snapshot round-trips, corrupt snapshot quarantine, dimension-aware layout, embedding and reranking over a local HTTP server, extraction provenance and calendar anchors against a local chat server, entities from extracted facts, and the extension hooks against a stub `ExtensionAPI`.

## Credits

MemKernel is by [flufy3d](https://github.com/flufy3d) and contributors: https://github.com/flufy3d/MemKernel, MIT licensed. This repo reuses its layout formula, record sizes, trust ring, retention formula and invariants. The original license text is in `LICENSES/MemKernel-MIT.txt`.

## License

MIT
