BEGIN;
-- Knowledge / RAG (workstream 10, first increment).
--
-- Tenant-scoped collections -> documents -> chunks. Access is scoped twice:
-- every row carries tenant_id with FORCE RLS (the isolation boundary), and
-- collections/documents/chunks carry an access scope (members < managers <
-- admins, mapped to knowledge.read/write/manage). The effective scope
-- (stricter of collection and document) is denormalized onto each chunk as
-- scope_rank at ingest, so retrieval enforces caller permission + collection
-- scope as SQL predicates before ranking — never as a post-filter.
--
-- Chunking is deterministic in @platform/knowledge; re-ingest replaces a
-- document's chunks atomically inside the canonical command transaction and
-- bumps document version, so citations (document/chunk/version/score) stay
-- exact. Deletion removes every chunk in the same transaction and leaves a
-- content-free tombstone plus the knowledge.document.deleted outbox event
-- for downstream propagation (caches, indexes, evaluation corpora).
--
-- Embeddings are pgvector (the stack already runs pgvector/pgvector:0.8.0-
-- pg16). The column is nullable: with no embedding provider configured the
-- platform is keyword-only and says so; the deterministic fake embedder is
-- labelled in embedding_model and refused in production by the API. No real
-- provider key is seeded or fabricated here.
--
-- Permissions knowledge.read/write/manage already exist in the 0002 catalog
-- and role templates; this migration only backfills instantiated system
-- roles and registers the search/ingest usage meters.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE SCHEMA IF NOT EXISTS knowledge;
GRANT USAGE ON SCHEMA knowledge TO platform_app;

CREATE TABLE knowledge.collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR length(description) <= 1000),
  access_scope text NOT NULL DEFAULT 'members'
    CHECK (access_scope IN ('members', 'managers', 'admins')),
  -- Denormalized rank of access_scope for the retrieval predicate; kept in
  -- sync by the CHECK below so it can never drift from the scope label.
  scope_rank integer NOT NULL
    CHECK ((access_scope = 'members' AND scope_rank = 1)
        OR (access_scope = 'managers' AND scope_rank = 2)
        OR (access_scope = 'admins' AND scope_rank = 3)),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, name)
);
CREATE INDEX knowledge_collections_tenant_status_idx
  ON knowledge.collections (tenant_id, status, scope_rank);
CREATE TRIGGER knowledge_collections_touch_updated_at
  BEFORE UPDATE ON knowledge.collections
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE knowledge.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  collection_id uuid NOT NULL,
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 300),
  source_type text NOT NULL DEFAULT 'text' CHECK (source_type IN ('text', 'markdown')),
  language text NOT NULL DEFAULT 'unknown'
    CHECK (language IN ('en', 'ar', 'mixed', 'unknown')),
  access_scope text NOT NULL DEFAULT 'members'
    CHECK (access_scope IN ('members', 'managers', 'admins')),
  -- Effective scope rank: stricter of collection and document scope,
  -- recomputed by the ingest/scope commands in the same transaction.
  scope_rank integer NOT NULL CHECK (scope_rank BETWEEN 1 AND 3),
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'deleted')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  char_count integer NOT NULL DEFAULT 0 CHECK (char_count >= 0),
  chunk_count integer NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  embedding_model text CHECK (embedding_model IS NULL OR length(embedding_model) <= 160),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  ingested_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, collection_id)
    REFERENCES knowledge.collections (tenant_id, id),
  CHECK ((status = 'deleted') = (deleted_at IS NOT NULL)),
  CHECK (status <> 'deleted' OR chunk_count = 0)
);
CREATE INDEX knowledge_documents_collection_idx
  ON knowledge.documents (tenant_id, collection_id, status, scope_rank);
CREATE INDEX knowledge_documents_freshness_idx
  ON knowledge.documents (tenant_id, status, ingested_at DESC);
CREATE TRIGGER knowledge_documents_touch_updated_at
  BEFORE UPDATE ON knowledge.documents
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE knowledge.chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  collection_id uuid NOT NULL,
  document_id uuid NOT NULL,
  document_version integer NOT NULL CHECK (document_version >= 1),
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  content text NOT NULL CHECK (length(content) BETWEEN 1 AND 10000),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  char_start integer NOT NULL CHECK (char_start >= 0),
  char_end integer NOT NULL CHECK (char_end > char_start),
  access_scope text NOT NULL
    CHECK (access_scope IN ('members', 'managers', 'admins')),
  scope_rank integer NOT NULL
    CHECK ((access_scope = 'members' AND scope_rank = 1)
        OR (access_scope = 'managers' AND scope_rank = 2)
        OR (access_scope = 'admins' AND scope_rank = 3)),
  -- Heuristic prompt-injection flag from @platform/knowledge; content stays
  -- retrievable as untrusted data, the flag travels with the citation.
  injection_suspected boolean NOT NULL DEFAULT false,
  embedding vector(384),
  embedding_model text CHECK (embedding_model IS NULL OR length(embedding_model) <= 160),
  search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, document_id, chunk_index),
  FOREIGN KEY (tenant_id, collection_id)
    REFERENCES knowledge.collections (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id)
    REFERENCES knowledge.documents (tenant_id, id),
  CHECK ((embedding IS NULL) = (embedding_model IS NULL))
);
CREATE INDEX knowledge_chunks_scope_idx
  ON knowledge.chunks (tenant_id, scope_rank, collection_id);
CREATE INDEX knowledge_chunks_search_vector_idx
  ON knowledge.chunks USING gin (search_vector);
CREATE INDEX knowledge_chunks_embedding_idx
  ON knowledge.chunks USING hnsw (embedding vector_cosine_ops)
  WHERE embedding IS NOT NULL;

ALTER TABLE knowledge.collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.collections FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge.collections
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE knowledge.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge.documents
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE knowledge.chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge.chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge.chunks
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

-- Chunks are replaceable/deletable inside ingest and delete commands;
-- collections and documents are tombstoned/archived, never hard-deleted by
-- the runtime role, so audit and citation history cannot be erased quietly.
GRANT SELECT, INSERT, UPDATE ON knowledge.collections TO platform_app;
GRANT SELECT, INSERT, UPDATE ON knowledge.documents TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge.chunks TO platform_app;
REVOKE DELETE, TRUNCATE ON knowledge.collections, knowledge.documents FROM platform_app;

INSERT INTO platform.meter_definitions (
  meter_key, version, description, unit, aggregation_behavior, source_of_truth,
  retry_creates_unit, may_be_billable, provider_cost_applies, allowed_dimensions
) VALUES
  (
    'knowledge.search', 1,
    'One access-scoped knowledge retrieval, including refused (no relevant knowledge) outcomes.',
    'search', 'SUM', 'knowledge_retrieval', false, false, false,
    ARRAY['outcome', 'embedding_model', 'hit_count']
  ),
  (
    'knowledge.document.ingest', 1,
    'One knowledge document ingested or re-ingested through the canonical command path.',
    'document', 'SUM', 'knowledge_ingestion', false, false, false,
    ARRAY['embedding_model', 'chunk_count', 'language']
  )
ON CONFLICT (meter_key, version) DO NOTHING;

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code IN
    ('knowledge.read', 'knowledge.write', 'knowledge.manage')
ON CONFLICT DO NOTHING;

COMMIT;
