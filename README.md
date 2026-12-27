# pi-memkernel

[中文](README.zh-CN.md)

Project memory for Pi. The 0.6.0 development branch defaults to local MemKernel storage and Qwen3 retrieval without a remote extraction model. Recalled text still goes to the selected Pi model.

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
git clone --branch feat/local-memory-v0.6 https://github.com/r007b34r/pi-memkernel.git
pi install ./pi-memkernel
```

## Settings

Merge the following into the user settings file `~/.pi/agent/settings.json` (or `settings.json` under `PI_CODING_AGENT_DIR`) and `/reload`. Project settings cannot opt you into capture.

```json
{
  "memkernel": {
    "backend": "local",
    "policy": "curated",
    "recall": {
      "maxItems": 3,
      "minScore": 0.7
    },
    "retention": {
      "userDays": 180,
      "toolDays": 7
    },
    "privacy": {
      "filterSecrets": true,
      "captureAssistant": false,
      "captureToolOutput": false
    },
    "isolation": {
      "homeDirectory": "manual"
    },
    "maxFactLength": 400
  }
}
```

- manual: explicit remember requests and manual lookups only. curated also captures short preference statements and recalls relevant facts. automatic requires an explicit service backend and queues eligible user turns for extraction. Assistant replies and tool outputs require separate opt-ins in automatic mode.
- The filter skips markup, multiline text, suspected credentials and oversized facts. Secret filtering cannot be disabled and is not a guarantee. Set maxFactLength to 16–2000 UTF-16 units. Optional rememberPrefixes and preferencePrefixes arrays replace the built-in English and Chinese triggers.
- Home defaults to manual; set homeDirectory to inherit to follow the global policy. Use /memkernel scope NAME for a namespace inside this directory, /memkernel scope - to reset. Reselect the scope after reload or in a new session.
- /memkernel shows status. Try “remember staging port: 7443”. Local writes replace earlier values of the same key and source. Pi controls exposure of memkernel_recall, memkernel_status, memkernel_remember and memkernel_report (lower-trust evidence).
- Automatic recall is limited to the current turn and 1–20 user facts with minScore in [0,1]. Reports are manual-only. Local retention filters records by UTC calendar days (1–3650), not physical erasure. The service uses keyword matching when no score is supplied and owns its own expiry and deduplication.

## Backends and upgrading

- local: a private Python worker reuses retrieval models until idle for 60 seconds. Default interpreter: ~/.local/share/pi-memkernel/venv/bin/python (venv/Scripts/python.exe on Windows). Override with an absolute MEMKERNEL_PYTHON path. A compatible upstream wheel and local weights are required.
- service: upstream memkernel serve may send content to its configured extraction provider. Without an explicit backend, MEMKERNEL_URL, MEMKERNEL_PORT or MEMKERNEL_BIN selects service for compatibility. Loopback only, port 8850 by default. A custom URL expects an existing service unless MEMKERNEL_AUTOSTART=1; use 0 to prohibit launch. Keep the service token private.
- MEMKERNEL_DATA_DIR defaults to ~/.local/share/pi-memkernel/data; MEMKERNEL_CAPACITY_KB defaults to 128. Local stores live in curated/. Switching backends does not migrate snapshots or pending jobs. To retain the 0.5 extraction workflow select service and automatic explicitly, then opt into any additional capture.
- Optional migration: stop old writes and let the queue drain. In local mode in the original directory and default scope, /memkernel migrate check counts eligible active user facts from the saved service snapshot. /memkernel migrate apply requires interactive confirmation, backs up the complete original snapshot and imports filtered facts into an empty store with today's date. Protect the backup: it can contain sensitive history. Existing targets or conflicting keys block import.
- /memkernel migrate rollback moves an unchanged import to .rolled-back.npz after confirmation. Later writes block rollback. The original snapshot is untouched; select service and reload to use it again. There is no automatic merge.

## Development

```bash
bun install
bun test
~/.local/share/pi-memkernel/venv/bin/python -B -m unittest test.local_test
bun test/worker.integration.ts
bun run typecheck
```

## Credits

MemKernel is by [flufy3d](https://github.com/flufy3d) and contributors: https://github.com/flufy3d/MemKernel, MIT licensed. Its license text is in `LICENSES/MemKernel-MIT.txt`.

## License

MIT
