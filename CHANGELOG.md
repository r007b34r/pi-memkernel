# Changelog

## 0.2.1

- Reranker accepts llama.cpp's `relevance_score` field as well as `score`.
- `scripts/start-models.sh` starts the Qwen3 embedding and rerank llama.cpp servers with the documented ports and aliases.
- Both READMEs document the local llama.cpp + Qwen3 model setup and the dimension trade-off (83 index slots at 256 dims, 21 at 1024, on a 128 KB store).

## 0.2.0

- Embedding backend: OpenAI-compatible /v1/embeddings over HTTP (llama.cpp, Ollama, OpenAI), Matryoshka truncation via PI_MEMKERNEL_EMBED_DIM, fallback to the built-in hash embedder when the endpoint fails.
- Reranker backend over HTTP /rerank, blended with the fused score; a failing reranker keeps the original order.
- Ring-0 Log-Det selection: greedy D-optimal subset choice over candidate vectors instead of a plain score sort.
- One-hop entity diffusion in retrieval and periodic consolidation of near-duplicate items at the 85% low-water mark.
- Layout keeps the index zone's byte share when the embedding dimension grows (dim 256 fits 83 slots at 128 KB).
- 51 tests, including a local HTTP embedding/rerank integration test.

## 0.1.0

- First release: MemKernel's fixed-byte five-zone store, eight invariants, transactions, U>T>A trust ring and retention-weighted eviction ported to TypeScript.
- Pi extension hooks: session load/save, before_agent_start recall injection, tool_result and agent_end capture.
- Tools: memkernel_recall, memkernel_remember, memkernel_report, memkernel_status; command /memkernel.
- CJK-aware lexical tokens (unigrams and bigrams) and hashed character-trigram vector retrieval.
