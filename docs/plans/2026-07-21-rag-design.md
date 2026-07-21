# RAG Design — Hybrid Retrieval over NZ Court Decisions

**Date:** 2026-07-21
**Goal:** Add a Retrieval-Augmented Generation layer on top of the existing scraper so users can ask natural-language questions and get grounded, **citable** answers over the ~7,100 decisions already stored in R2 (NZSC, NZCA, NZHC). Runs entirely on Cloudflare (Workers AI + Vectorize + D1 + R2 + Queues + Workflows).

---

## Motivation

The scraper populates R2 with decision text and tracks metadata in D1 (`cases`). Today those are only retrievable by exact `court/year/num`. The RAG layer makes the corpus _queryable by meaning_ while preserving the two things legal work demands:

- **Verbatim citations** — answers quote the actual paragraph and cite it as `per <Citation> at [n]`.
- **Exact-term recall** — party names, neutral citations, and statutory refs (`s 32(3)`) must match precisely, which pure vector search is weak at.

This is why retrieval is **hybrid** (dense + BM25) with a reranker, not the `topK=1` dense-only pattern from the Cloudflare tutorial.

Fine-tuning / LoRA / continued-pretraining are explicitly **out of scope**: at ~35–45M tokens the corpus is far too small to teach knowledge into weights, updates constantly, and can't produce verbatim citations. RAG is the correct tool. (A small behavioural LoRA for drafting style is a possible _phase 3_, never the knowledge store.)

---

## Scope

**In scope (v1):**

- Index the **`.txt`** decisions (the ~7,100-doc bulk; `r2_key` ending `.txt`).
- Hybrid retrieval (Vectorize dense + D1 FTS5 BM25) → RRF merge → rerank → reader.
- Query API returning an answer plus structured citations.

**Deferred:**

- **PDFs (626) + RTFs** — need text extraction / OCR first (phase 2).
- Behavioural LoRA for NZ drafting conventions (phase 3).
- Streaming responses, auth, UI.

---

## Build approach: managed (AI Search) vs custom pipeline

Cloudflare **AI Search** (managed RAG) can point directly at the `nzill-decisions` R2 bucket and auto-handle chunking → embedding → Vectorize → generation + optional rerank, with source citations. It's the fastest path to _a_ working answer. The trade-offs against the custom pipeline in this doc:

|           | AI Search (managed)                                                       | Custom pipeline (this doc)                                                             |
| --------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Effort    | Point at R2, configure, done                                              | Build indexing + retrieval + query code                                                |
| Chunking  | Generic auto-chunk (won't align to `[n]` paragraphs)                      | Paragraph-aligned on the decision's own numbering → cleaner `at [n]` citations         |
| Retrieval | **Hybrid + rerank + query-rewrite** (managed, `retrieval_type: "hybrid"`) | Hybrid dense + BM25 (FTS5) with full control of fusion/weighting                       |
| Reader    | Claude / GPT-5 / Gemini / Grok / Llama / Qwen                             | Anything on `env.AI` (**Gemma 4, Kimi K2.5**) or external API (**Kimi K3**, Claude, …) |
| Sync      | Auto re-index on R2 change (1–24h interval)                               | Explicit `/index` (incremental via `indexed_at`)                                       |
| Control   | Config knobs (chunk size, models, filters, threshold)                     | Full control of metadata, filters, fusion, prompts                                     |

**Recommendation:** the two aren't mutually exclusive, and AI Search is more capable than first assumed — it already does **hybrid retrieval + reranking + query rewrite**. So **stand up AI Search first** as the baseline (chosen: `qwen3-embedding-0.6b` + `bge-reranker-base` + Llama 3.3 70B reader). The custom pipeline's remaining edge is narrower than the retrieval story suggested: **paragraph-aligned citations** and **reader freedom (Gemma 4 / Kimi)**. Build it only if the baseline's generic chunking hurts citation quality in practice, or you specifically want a Gemma/Kimi reader. If AI Search is good enough, the custom path may be unnecessary.

### AI Search baseline — concrete setup (chosen path)

1. **Create the instance via wrangler** (one command; provisions the backing Vectorize index + AI Gateway automatically). Requires `wrangler login` first.
   ```sh
   wrangler ai-search create nzlii-rag \
     -n nzlii \
     --type r2 --source nzill-decisions \
     --embedding-model @cf/qwen/qwen3-embedding-0.6b \
     --generation-model @cf/meta/llama-3.3-70b-instruct-fp8-fast \
     --hybrid-search \
     --reranking --reranking-model @cf/baai/bge-reranker-base \
     --chunk-size 512 --chunk-overlap 15 \
     --max-num-results 10 --score-threshold 0.4 \
     --include-items '**/*.txt'
   ```
   The instance lives in the **`nzlii`** namespace → bind it with `[[ai_search_namespaces]]` (binding `AI_SEARCH`, namespace `nzlii`) and resolve in code via `env.AI_SEARCH.get("nzlii-rag")`. `--chunk-overlap` is a **percentage (max 30)**, not tokens. `--include-items '**/*.txt'` scopes phase 1 to the text decisions; drop it (or add PDF/RTF globs) in phase 2. `--chunk-size 512` keeps chunks within the reranker's 512-token cap. Config is editable later with `wrangler ai-search update nzlii-rag …`.
2. **Let the first index job run** (watch progress in the dashboard/Instances API). Indexes only text-extractable files → the `.txt` decisions; PDFs/RTFs wait for phase 2.
3. **Bind it into the Worker** (`wrangler.toml`). The instance is in the `nzlii` namespace, so use the **namespace binding** (the single-instance `[[ai_search]]` binding only resolves the default namespace):
   ```toml
   [[ai_search_namespaces]]
   binding = "AI_SEARCH"
   namespace = "nzlii"
   ```
4. **Query route** — `GET /ask?q=...` resolves the instance via `.get()` then calls `chatCompletions` (retrieval + generation) with hybrid retrieval, rerank, and the Llama reader:
   ```ts
   const res = await env.AI_SEARCH.get("nzlii-rag").chatCompletions({
     model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
     messages: [
       { role: "system", content: GROUNDING_PROMPT },
       { role: "user", content: q },
     ],
     ai_search_options: {
       retrieval: {
         retrieval_type: "hybrid",
         fusion_method: "rrf",
         max_num_results: 10,
         match_threshold: 0.4,
         context_expansion: 1,
       },
       reranking: { enabled: true, model: "@cf/baai/bge-reranker-base" },
     },
   });
   // query_rewrite omitted: the instance has no rewrite model configured. To enable it,
   // set one via `wrangler ai-search update nzlii-rag -n nzlii --...` then add query_rewrite here.
   // res.choices[0] → answer; each retrieved chunk carries id/score/text/item (source metadata) for citations
   ```
   `GET /retrieve` calls `env.AI_SEARCH.get("nzlii-rag").search()` (retrieval only) to eyeball chunk quality without generation.
5. **Grounding prompt:** prepend a system message instructing the reader to answer only from retrieved context, quote verbatim, cite `per <citation> at [n]` (parse citation from the chunk's `item` metadata / filename), and say "not found" rather than guess.

The sections below specify the **custom pipeline** (the target architecture), kept for when/if the baseline is outgrown.

---

## Architecture

```
Indexing (batch, reuses the scraper's Queue fan-out pattern)
  POST /index  (or cron)
    └─► IndexOrchestratorWorkflow
          reads cases WHERE status='done' AND r2_key LIKE '%.txt' AND indexed_at IS NULL
          enqueues one INDEX_QUEUE message per case  (batches of 100)

  INDEX_QUEUE consumer  (per message: { court, year, num, r2_key })
    └─► R2.get(r2_key)                         → decision text
    └─► parseParagraphs(text)                  → [{ paraNo, text }], + header metadata
    └─► AI.run(bge-m3, [chunk texts])          → embeddings (batched per case)
    └─► VECTORIZE.upsert(vectors + metadata)   → dense index
    └─► D1 insertChunks(...)                    → chunks table (+ FTS5 auto-synced)
    └─► D1 markIndexed(court, year, num)

Query
  GET /query?q=...&court=&year=&topK=
    ├─► AI.run(bge-m3, q)               → query vector
    ├─► VECTORIZE.query(vec, topK=20, filter?)     ┐
    └─► D1 FTS5 MATCH(q, limit 20)                  ├─► RRF merge → candidate set (~30)
                                                    ┘
    └─► AI.run(bge-reranker-base, q, candidates)    → top 6
    └─► AI.run(gemma-4-26b-a4b-it, system+context+q)→ grounded answer
    └─► Response.json({ answer, citations[] })
```

**Key design decisions:**

- **Reuse the Queue fan-out, not a monolithic workflow.** ~7,100 cases × tens of paragraphs each ≈ **300k–1M chunks**. A single Workflow would blow the step limit; the existing per-case Queue pattern (with retries + backpressure) is already proven for exactly this shape of work.
- **Hybrid retrieval.** Dense catches paraphrase/semantic matches; FTS5 BM25 catches exact legal terms. Merged with **Reciprocal Rank Fusion** (parameter-light, no score normalisation needed), then reranked.
- **Chunk on the decision's own `[n]` numbering.** Legal docs have native, citable boundaries — chunking on them keeps `at [45]` citations intact. Falls back to fixed-size overlapping windows for unnumbered docs.
- **D1 holds chunk text; Vectorize holds vectors + filter metadata only.** Keeps vector metadata under the 10KiB/vector limit and lets the reranker/reader read authoritative text from D1.
- **Reader is pluggable** behind one `read()` function (see Model choices), so tiering up to a frontier model later is a localised change.
- **512-token cap drives chunking.** On Workers AI, both `bge-m3` and `bge-reranker-base` accept only **512 input tokens**. The reranker is the binding constraint (the chosen embedder `qwen3-embedding-0.6b` allows 8,192), so chunks target **≤512 tokens**: merge sub-threshold paragraphs up to the cap, hard-split only individual paragraphs that exceed it.
- **Immutable-dimension guard:** the Vectorize index dimension is fixed at creation. Both candidate embedders (`qwen3-embedding-0.6b`, `bge-m3`) output **1024 dims** — so `--dimensions=1024` is safe and lets us swap embedders without recreating the index. (Confirmed against the AI Search supported-models list.)

---

## Storage

### D1 (`nzill`) — new `chunks` table + FTS5

```sql
-- One row per indexed paragraph/chunk.
CREATE TABLE IF NOT EXISTS chunks (
  id         INTEGER PRIMARY KEY,          -- rowid; used as FTS5 content_rowid
  chunk_key  TEXT    NOT NULL UNIQUE,      -- "{court}:{year}:{num}:{paraNo}" == Vectorize vector id
  court      TEXT    NOT NULL,
  year       INTEGER NOT NULL,
  num        TEXT    NOT NULL,
  citation   TEXT,                         -- e.g. "[2015] NZSC 142"
  para_no    INTEGER,                      -- paragraph number; NULL for header/unnumbered
  text       TEXT    NOT NULL,
  r2_key     TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_case ON chunks (court, year, num);

-- BM25 full-text index over chunk text (external-content, synced via triggers).
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text,
  content='chunks',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;

-- Track which cases have been indexed (idempotent re-runs, incremental indexing).
ALTER TABLE cases ADD COLUMN indexed_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_indexed ON cases (indexed_at);
```

Applied as a new migration file (`schema-rag.sql`) so the existing `cases` schema is untouched.

### Vectorize (`nzill-chunks`)

```
npx wrangler vectorize create nzill-chunks --dimensions=1024 --metric=cosine   # confirm dims first
npx wrangler vectorize create-metadata-index nzill-chunks --property-name=year --type=number
```

- **Vector id** = `chunk_key` (`"{court}:{year}:{num}:{paraNo}"`, well under the 64-byte id limit).
- **Namespace** = `court` (only 3 values → cheap coarse filter; ≤64 bytes, ≤1000 namespaces limit easily met).
- **Metadata** = `{ year, num, citation, para_no }` — `year` gets a metadata index for range filters (e.g. post-2015). Chunk text is **not** stored here (lives in D1).

### R2 (`nzill-decisions`) — unchanged

Source of truth for decision text; the index consumer reads it via `r2_key`.

---

## Components

### `parseParagraphs` (new, in `src/lib/parse.ts`)

Pure function: `(text: string) => { header: HeaderMeta; chunks: ParsedChunk[] }`.

- Runs on the output of the existing `extractText`.
- **Header metadata:** neutral citation (`/\[\d{4}\]\s+NZ[A-Z]+\s+\d+/`), court, parties (`BETWEEN … AND …`), judgment date — reuses the same regex-first style as `parseCourts`/`cleanTitle`.
- **Body chunks:** split on paragraph markers `/\n\[(\d+)\]\s/`, capturing `paraNo`. Merge stray sub-threshold fragments into the previous chunk; hard-split any chunk exceeding the embedder token budget.
- **Fallback:** decisions with no `[n]` numbering → fixed ~512-token windows with ~64-token overlap, `paraNo = null`.
- Fully unit-tested in `parse.test.ts` (real decisions have quirks: footnote markers `[1]` inline, `REASONS` headers, unnumbered minute sheets).

### `lib/ai.ts` (new)

Thin Effect wrappers over the `AI` binding:

- `embed(env, texts: readonly string[]): Effect<number[][], AiError>` — `@cf/baai/bge-m3`, batched.
- `rerank(env, query, docs): Effect<readonly Scored[], AiError>` — `@cf/baai/bge-reranker-base`, returns docs sorted by relevance.
- `read(env, question, context: readonly Citation[]): Effect<string, AiError>` — default `@cf/google/gemma-4-26b-a4b-it`; **single seam** for swapping the reader model.

### `lib/vectorize.ts` (new, mirrors `lib/d1.ts`)

- `upsertChunks(env, vectors): Effect<void, StorageError>` — batched upserts.
- `queryDense(env, vec, opts): Effect<readonly Match[], StorageError>` — topK + optional `{ court, yearFilter }`.

### `lib/d1.ts` (additions)

- `insertChunks`, `markIndexed`, `queryUnindexed` (drives the orchestrator).
- `getChunksByKeys(keys)` — hydrate reranker/reader input from dense-match ids.
- `ftsSearch(query, limit)` — BM25 `MATCH` returning `{ chunk_key, rank }`.

### `lib/retrieve.ts` (new)

- `rrfMerge(dense, sparse, k=60)` — pure, unit-tested. Fuses the two ranked lists into one candidate set.
- `retrieve(env, query, opts)` — orchestrates embed → dense ∥ FTS5 → RRF → hydrate → rerank → top-N. Returns `Citation[]` for the reader.

### `IndexOrchestratorWorkflow` + INDEX_QUEUE consumer

- Orchestrator mirrors `OrchestratorWorkflow`: reads unindexed `done` `.txt` cases, enqueues in batches of 100. Fire-and-forget.
- Consumer mirrors the existing `queue` handler: R2 get → `parseParagraphs` → `embed` → `upsertChunks` + `insertChunks` → `markIndexed`. Reuses `RateLimiterDO` (or a sibling) to stay under Workers AI neuron limits; transient failures use native `msg.retry`.

### HTTP API additions (`src/index.ts`)

| Route                              | Description                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| `POST /index?force=1`              | Trigger `IndexOrchestratorWorkflow` (indexes unindexed cases; `force` re-indexes all) |
| `GET /query?q=&court=&year=&topK=` | Full RAG: hybrid retrieve → rerank → reader → `{ answer, citations[] }`               |
| `GET /search?q=&court=&year=`      | Retrieval only (ranked chunks, no generation) — for debugging/eval                    |

---

## Model choices

| Role             | Model (Workers AI)                                               | Notes                                                                                                                                                                                   |
| ---------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Embedding        | `@cf/qwen/qwen3-embedding-0.6b`                                  | 1024-dim, **8,192 input tokens** — embeds whole legal paragraphs without splitting. `@cf/baai/bge-m3` (also 1024-dim, but 512-token cap) is the fallback; same dims so interchangeable. |
| Reranker         | `@cf/baai/bge-reranker-base`                                     | Query+doc → relevance score; biggest precision win for legal retrieval. 512-token input cap → sets the chunk-size target.                                                               |
| Reader (default) | `@cf/google/gemma-4-26b-a4b-it`                                  | 26B MoE, 4B active → cheap/fast, 256K context, native binding. Right-sized to synthesise 6 reranked passages.                                                                           |
| Reader (step-up) | Llama 3.3 70B / Kimi K2.5 (native), **Kimi K3 via Moonshot API** | Behind `read()`; route hard analytical queries here. K3 = external hop (latency, separate key, non-CF endpoint) — public data, so no confidentiality issue, purely a latency/cost call. |

> **Note on the custom vs managed split (below):** Gemma 4 and Kimi are reachable _only_ via the custom pipeline's direct `env.AI` / external-API calls. **AI Search's** reader list is different — Claude 3.7/4, GPT-5, Gemini 2.5 Pro/Flash, Grok 4, Llama, Qwen — and does **not** include Gemma 4 or Kimi.

**Reader system prompt** enforces grounding: answer only from provided context, quote verbatim, cite every proposition as `per <citation> at [para_no]`, and say "not found in the retrieved decisions" rather than guess.

---

## Scale & cost notes

- **~300k–1M chunks** to embed once (order-of-magnitude; confirm after `parseParagraphs` runs on a sample). This is a genuine batch job — the Queue + neuron rate limiting handle it; it is not a single request.
- **Vectorize:** well within index limits; namespace-per-court + `year` metadata index give cheap filtering.
- **D1:** chunk text roughly mirrors corpus size (~hundreds of MB) — within D1's 10GB ceiling.
- **Incremental:** the daily scraper cron marks new cases `done`; a follow-on `/index` (or chained cron) embeds only `indexed_at IS NULL` — no full re-index.

---

## Conventions

⚠️ **`CLAUDE.md` is stale.** The live code (post Cloudflare port) uses **Effect** (`Effect.tryPromise`, `Effect.flatMap`, `Effect.either`) and Effect **`Schema`** for validation — _not_ the `Result<T>`/`node:test` conventions the doc still describes. New RAG code follows the **actual** code:

- Effect for all async/error flow; tagged errors (`AiError`, extend the existing `ScraperError` union style in `types.ts`).
- Effect `Schema` for message/response validation (`IndexMessageSchema`, `QuerySchema`).
- Per-binding `lib/*.ts` modules with colocated `*.test.ts` (`vitest` / `*.workers.test.ts` for binding-backed tests).
- Functional style: pure functions, `matchAll`+`flatMap`, `readonly` types, no `as` casts, `toErrorMessage(unknown)`.

New `Env` members: `AI: Ai`, `VECTORIZE: VectorizeIndex`, `INDEX_QUEUE: Queue<IndexMessage>`, `INDEX_ORCHESTRATOR: Workflow`.

---

## Implementation order

1. **Pre-flight:** confirm bge-m3 output dims + reranker/reader model IDs against the account.
2. **Bindings + schema:** `[ai]` + `[[vectorize]]` in `wrangler.toml`; `Env` additions; `schema-rag.sql`; create Vectorize index + metadata index.
3. **`parseParagraphs` + tests** — deterministic, no cloud calls; the foundation.
4. **`lib/ai.ts`, `lib/vectorize.ts`, `lib/d1.ts` additions** + tests.
5. **`lib/retrieve.ts`** (RRF unit-tested) + `GET /search` to eyeball retrieval quality on a slice.
6. **Index pipeline:** `IndexOrchestratorWorkflow` + INDEX_QUEUE consumer + `POST /index`; index **one court/year** (e.g. NZSC/2015) end-to-end.
7. **`GET /query`** with reader; validate citations on the indexed slice.
8. **Scale out:** index all `.txt` cases; add incremental cron.
9. **Phase 2:** PDF/RTF extraction into the same pipeline.

```

```
