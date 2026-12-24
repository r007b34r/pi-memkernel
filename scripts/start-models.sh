#!/usr/bin/env bash
# Start the two Qwen3 GGUF models as local llama.cpp HTTP servers:
#   embedding on 127.0.0.1:8081 (/v1/embeddings), reranker on 127.0.0.1:8082 (/v1/rerank).
# Usage: scripts/start-models.sh [model-dir]
set -euo pipefail

MODEL_DIR="${1:-$HOME/models/memkernel}"
EMBED_MODEL="$MODEL_DIR/Qwen3-Embedding-0.6B-Q8_0.gguf"
RERANK_MODEL="$MODEL_DIR/qwen3-reranker-0.6b-q8_0.gguf"

for f in "$EMBED_MODEL" "$RERANK_MODEL"; do
  if [ ! -f "$f" ]; then
    echo "missing model: $f" >&2
    exit 1
  fi
done

llama-server -m "$EMBED_MODEL" --embeddings --host 127.0.0.1 --port 8081 -c 4096 \
  -a qwen3-embedding-0.6b -ngl 99 >"$MODEL_DIR/embed_server.log" 2>&1 &
echo "embed pid $!"
llama-server -m "$RERANK_MODEL" --reranking --host 127.0.0.1 --port 8082 -c 4096 \
  -a qwen3-reranker-0.6b -ngl 99 >"$MODEL_DIR/rerank_server.log" 2>&1 &
echo "rerank pid $!"

for port in 8081 8082; do
  for _ in $(seq 1 30); do
    if curl -fsS -m 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
      echo "port $port ready"
      break
    fi
    sleep 1
  done
done
