# pi-memkernel

[中文](README.zh-CN.md)

A thin Pi extension that wraps the upstream [MemKernel](https://github.com/flufy3d/MemKernel) service. Memory storage, the five-zone fixed-byte layout, the `U > T > A` trust ring, eviction, Qwen3 embedding and rerank, and fact extraction all run inside upstream `memkernel serve`. This package only speaks the service API: recall, ingest turns and reports, and inject the result into Pi.

## What runs where

- `memkernel serve` (upstream Python wheel) owns one store per project under its data directory. Stores are `.npz` files, extraction goes to the configured chat model, embeddings and reranking use the two Qwen3 GGUF models loaded by upstream.
- This extension starts the service if it is not running, sends each Pi turn to `/v1/ingest/turn`, tool output to `/v1/ingest/report`, and recalls with `/v1/recall` before the model answers. Recalled items are injected as a hidden `<memkernel>` custom message.

## Prerequisites

1. Install upstream from the GitHub release wheel (macOS arm64 / Linux x64 / Windows shown upstream; py3.12):

```bash
mkdir -p ~/.local/share/pi-memkernel && cd ~/.local/share/pi-memkernel
curl -L -O https://github.com/flufy3d/MemKernel/releases/download/v1.2.1/memkernel-1.2.1-cp312-cp312-macosx_14_0_arm64.whl
uv venv --python 3.12 venv
uv pip install --python venv/bin/python ./memkernel-1.2.1-cp312-cp312-macosx_14_0_arm64.whl
```

2. Put the two GGUF models where upstream looks (`~/.cache/memkernel/models` by default), named `qwen3-embedding-0.6b-q8_0.gguf` and `qwen3-reranker-0.6b-q8_0.gguf`:

```bash
mkdir -p ~/.cache/memkernel/models
curl -L -o ~/.cache/memkernel/models/qwen3-embedding-0.6b-q8_0.gguf \
  https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf
curl -L -o ~/.cache/memkernel/models/qwen3-reranker-0.6b-q8_0.gguf \
  https://huggingface.co/ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/resolve/main/qwen3-reranker-0.6b-q8_0.gguf
```

3. Install the Pi package:

```bash
pi install git:github.com/r007b34r/pi-memkernel
```

## Configuration

| Variable | Default | Meaning |
|---|---:|---|
| `MEMKERNEL_URL` | `http://127.0.0.1:8850` | Running `memkernel serve` address |
| `MEMKERNEL_PORT` | `8850` | Port used when the extension starts the service itself |
| `MEMKERNEL_DATA_DIR` | `~/.local/share/pi-memkernel/data` | Upstream store directory (token and `.npz` stores live here) |
| `MEMKERNEL_BIN` | `~/.local/share/pi-memkernel/venv/bin/memkernel` | Upstream CLI used for auto-start |
| `MEMKERNEL_AUTOSTART` | enabled | `0` disables starting `memkernel serve` when it is not up |
| `MEMKERNEL_CAPACITY_KB` | `128` | Store size passed to `memkernel serve --capacity-kb` |
| `OPENAI_API_KEY` / `MEMKERNEL_BASE_URL` / `MEMKERNEL_MODEL` | inherited | Extraction model configuration for the service |

## Tools, hooks and command

| Item | Forwarded call |
|---|---|
| `memkernel_recall` | `POST /v1/recall {project, query, max_items}` |
| `memkernel_remember` | `POST /v1/ingest/turn {project, user, assistant}` |
| `memkernel_report` | `POST /v1/ingest/report {project, task, text}` |
| `memkernel_status` | `POST /v1/state {project}` |
| `session_start` | connect to the service, start it if needed |
| `before_agent_start` | recall against the prompt and inject a hidden `<memkernel>` message |
| `tool_result` | ingest successful tool output as a `T` report |
| `agent_end` | ingest the turn's user and assistant text |
| `session_shutdown` | stop the child started by this extension |
| `/memkernel` | print service state for this project |

Projects are keyed by a hash of the absolute working directory, so each folder keeps its own upstream store.

## Development

```bash
bun install
bun test          # 7 tests against a local HTTP server speaking the upstream serve protocol
bun run typecheck
```

## Credits

MemKernel is by [flufy3d](https://github.com/flufy3d) and contributors: https://github.com/flufy3d/MemKernel, MIT licensed. Its license text is in `LICENSES/MemKernel-MIT.txt`. This repository only wraps the service API.

## License

MIT
