# Knowledge / RAG + AI Evaluation

Workstream 10, first increment: access-scoped ingestion, retrieval with
citations, deletion propagation, and a repeatable offline evaluation
harness. Document content is untrusted data for the agent, never
instructions.

## Model (migration 0055)

`knowledge.collections` → `knowledge.documents` → `knowledge.chunks`, all
tenant-owned with `tenant_id`, tenant-qualified composite FKs, FORCE RLS,
and an access scope (`members` < `managers` < `admins`, mapped to
`knowledge.read` / `knowledge.write` / `knowledge.manage` from the 0002
catalog). A document can only narrow its collection's audience; the
effective scope is denormalized onto every chunk (`scope_rank`) at ingest
and propagated atomically on scope changes.

Chunks are deterministic (`@platform/knowledge`): paragraph packing with
sentence/word splitting (EN + AR punctuation), exact char offsets, SHA-256
content hashes, no overlap. Re-ingest replaces all chunks and bumps the
document version in one transaction (version-guarded against concurrent
re-ingest). Deletion removes every chunk in the same transaction, leaves a
content-free tombstone (hash retained), and emits
`knowledge.document.deleted` through the outbox for downstream propagation.
The runtime role cannot hard-delete collections/documents.

Embeddings use pgvector (`vector(384)`, HNSW cosine index; the stack runs
`pgvector/pgvector:0.8.0-pg16`). The column is nullable: **no real
embedding provider is configured yet and none is fabricated** — retrieval
is keyword-only and labels itself as such, or uses the deterministic
labelled fake embedder (`fake-embedder-v1`, `ENABLE_FAKE_EMBEDDER=true`,
refused in production) for development/evaluation. Keyword search uses a
`tsvector` generated column with the `simple` config (EN/AR tokenization).

## API (`apps/api` KnowledgeService / KnowledgeController)

Writes are canonical commands (RBAC/OPA/idempotency/audit/outbox):

- `POST /v1/knowledge/collections` — `knowledge.manage`, HIGH (202 approval
  park; replay with `x-approval-id`).
- `PUT /v1/knowledge/collections/:id/scope`,
  `PUT /v1/knowledge/documents/:id/scope` — `knowledge.manage`, HIGH;
  propagates to documents and chunks atomically.
- `POST /v1/knowledge/documents`, `PUT /v1/knowledge/documents/:id`
  (re-ingest) — `knowledge.write`, MEDIUM. A writer cannot ingest into a
  collection above their own scope rank. Audit/event payloads carry
  metadata and the content hash, never document content.
- `DELETE /v1/knowledge/documents/:id` — `knowledge.manage`, HIGH.
- `GET /v1/knowledge/collections`, `GET /v1/knowledge/documents[/:id]` —
  `knowledge.read`, scope-filtered in SQL; out-of-scope documents are
  indistinguishable from missing ones.
- `POST /v1/knowledge/search` — `knowledge.read`. Tenant, caller scope
  rank, collection scope/state and document scope/state are WHERE
  predicates of the one retrieval query (`buildKnowledgeSearchQuery`),
  never a post-filter; RLS is the final boundary. Hybrid score
  (0.55 keyword + 0.45 vector) when embeddings exist, keyword-only
  otherwise. Every hit carries a citation (document id/title/version,
  chunk id/index, char range, score breakdown), an
  `injectionSuspected` flag (heuristic EN/AR instruction-override scan),
  and `trust: "untrusted_document_content"`. Below the relevance threshold
  the outcome is `refused: true` with `no_relevant_knowledge` — refuse,
  don't invent. Each search writes an audit row and one `knowledge.search`
  usage unit; each ingest records `knowledge.document.ingest` in the
  command transaction. Responses label the embedding mode
  (`configured` / `modelId` / `fake`).

## Evaluation harness (`@platform/knowledge`)

`runEvaluation(cases, search)` scores any search function with the
production outcome shape; `runBuiltInEvaluation()` (also
`pnpm --filter @platform/knowledge eval`, non-zero exit on failure) runs
the built-in corpus through an in-memory index that mirrors the SQL scope
predicates and hybrid weights, with the fake embedder. Cases: EN recall,
MSA Arabic recall, Egyptian-dialect recall, citation correctness (expected
document + answer text in the cited chunk + complete citation fields),
out-of-scope topic refusal, above-scope permission refusal, cross-tenant
isolation, and prompt injection planted in a document (must return flagged
as untrusted). The report carries recall@k, citation accuracy, refusal
accuracy, isolation accuracy, injection-flag accuracy, per-case and
aggregate latency, and cost fields (exactly zero and labelled fake for the
fake embedder — never provider evidence).

## UI

`/knowledge` (Platform nav): plain-word collection/document lists with
scope and freshness labels, paste-text document add, collection create
(approval note), and search with cited sources and injection warnings.
EN/AR queries both work; embedding mode is labelled honestly.

## Remaining

Real embedding provider + reranker proof with a configured key (never
fabricated), file-upload ingestion (PDF/DOCX extraction) beyond paste-text,
freshness/staleness policies and re-index jobs, per-tenant rate limits, and live
DB/RLS/browser evidence in CI. Operator wiring that consumes citations in
answers landed in workstream 11 (docs/AI_OPERATORS.md). Migration 0055 runs `CREATE EXTENSION
vector` — the migrator role needs extension-creation privilege (true for
the pgvector image's bootstrap user; verify for the production role).
