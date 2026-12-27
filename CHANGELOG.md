# Changelog

## 0.6.0 — development

- Breaking: new installs use local storage and curated capture. No automatic transcript or tool ingestion by default. Existing service environment overrides still select the service backend.
- Added user-level policies, named scopes, request-only recall, credential filters, local retention, fact replacement and a reusable Python worker with an idle timeout.
- Added opt-in migration of active user facts with a backup and guarded rollback. Existing snapshots are never overwritten. See the upgrade notes before switching backends.

## 0.5.0

- Rewritten as a thin wrapper around upstream `memkernel serve`: recall, ingest turn/report, state and auto-start go to the upstream HTTP API; no local reimplementation of the kernel.
- 7 tests against a local server speaking the upstream serve protocol.

## 0.4.0

- Local llama.cpp auto-start: when Qwen3 embedding and rerank GGUF files are found, llama-server children are spawned on free loopback ports at session_start and stopped at session_shutdown; explicit URL variables override, PI_MEMKERNEL_LOCAL_LLAMA=0 disables.
- Extracted facts now carry entities into the entity table and item edges.
- 64 tests.

## 0.3.0

- Background fact extraction: turns are sent to an OpenAI-compatible chat model (`PI_MEMKERNEL_EXTRACT_URL/MODEL/KEY`) and parsed into add/supersede facts; raw turns are not stored while an extractor is configured.
- Provenance checks before a fact enters the store: invented ports, paths and error codes are dropped, years must be within ±5 years of the current year, full-width quotes normalized.
- Write-error counter exposed in `memkernel_status`.
- LLM-assisted consolidation for near-duplicate clusters (cosine >= 0.88, same trust), falling back to the deterministic merge.
- 63 tests.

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
