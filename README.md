# pi-memkernel

MemKernel ported to a Pi coding agent extension. A fixed-byte project memory store with a `U > T > A` trust ring, byte-budgeted eviction, transactions and the eight physical invariants, wrapped in Pi's extension lifecycle.

- 128 KB project store by default (`PI_MEMKERNEL_BUDGET_KB`, 32 KB to 4 MB).
- Five-zone fixed-byte layout, ported from MemKernel `compute_layout` (`src/kernel/layout.ts`).
- User-asserted items (`U`) cannot be overwritten or superseded by tool output (`T`) or assistant chatter (`A`).
- Per-project snapshot under `~/.pi/agent/memkernel/<project>.json`.
- No Python, no C++, no GGUF models, no external dependencies at runtime.

## Install

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

Or try it for one invocation:

```bash
pi -e git:github.com/r007b34r/pi-memkernel
```

Restart Pi or `/reload` afterwards.

## Configuration

| Variable | Default | Meaning |
|---|---:|---|
| `PI_MEMKERNEL_BUDGET_KB` | `128` | Fixed byte budget of the store, clamped to 32–4096 KB (non-finite values fall back to 128) |
| `PI_MEMKERNEL_READ_TOKENS` | `1200` | Token budget for recalled memory per turn |
| `PI_MEMKERNEL_DIR` | `~/.pi/agent/memkernel` | Where per-project snapshots live |

## Tools

| Tool | Trust | What it does |
|---|---|---|
| `memkernel_recall` | read | Hybrid BM25 + hashed character-trigram cosine recall under a token budget |
| `memkernel_remember` | `U` | Store a durable user fact, rule or preference (`core`, `durable`, `event`, `buffer`) |
| `memkernel_report` | `T` | Store tool/subagent evidence; never overwrites a user rule |
| `memkernel_status` | read | Items, pressure, byte layout and store path |

`/memkernel` prints the same status in the TUI.

## Hooks

- `session_start` loads the project store from disk; `session_shutdown` waits for pending writes.
- `before_agent_start` recalls against the user prompt, injects a hidden `<memkernel>` custom message, then records the prompt as a `U` event.
- `tool_result` records successful tool output as `T` buffer items.
- `agent_end` records assistant text as `A` buffer items.

## Layout and invariants

The store mirrors MemKernel's zones and sizing:

```
capacity = page pool + index + items + entities + name arena + edges + tx reserve
```

`verifyInvariants()` enforces the eight invariants after every write (the transaction rolls back on failure): byte budget including zone array sizes, acyclic unshared page chains with exact token counts, dense index references, name arena bounds, canonical entity ids, edge endpoints/degrees, active items own pages and index slots (no orphan pages/slots), and a single style-focus item.

## Retrieval

MemKernel uses Qwen3-Embedding-0.6B + Qwen3-Reranker-0.6B through llama.cpp. This port has no model runtime: lexical scoring is BM25 over Latin words and CJK unigrams/bigrams, and the vector is a hashed character-trigram embedding quantized to int8 (`dim` bytes per index entry, matching the index zone). It ranks well for small project stores but does not match a 0.6B embedding model on long paraphrased memories.

## Development

```bash
bun install
bun test        # 31 tests: layout, store, trust, eviction, recall, persistence, extension
bun run typecheck
```

## License

MIT
