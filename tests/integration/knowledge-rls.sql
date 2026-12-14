-- Knowledge / RAG (0055) tenant isolation, scope-rank consistency and
-- delete rules: chunks are replaceable, collections/documents tombstone.
-- Runs as platform_app after fixtures.

DO $$
DECLARE target text;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'knowledge.collections', 'knowledge.documents', 'knowledge.chunks'
  ] LOOP
    IF to_regclass(target) IS NULL THEN
      RAISE EXCEPTION 'Missing table %', target;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.oid = target::regclass AND a.attname = 'tenant_id'
        AND a.attnotnull AND NOT a.attisdropped
    ) THEN
      RAISE EXCEPTION '% lacks NOT NULL tenant_id', target;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class
      WHERE oid = target::regclass AND relrowsecurity AND relforcerowsecurity
    ) THEN
      RAISE EXCEPTION '% lacks FORCE ROW LEVEL SECURITY', target;
    END IF;
  END LOOP;
  FOREACH target IN ARRAY ARRAY['knowledge.collections', 'knowledge.documents'] LOOP
    IF has_table_privilege('platform_app', target, 'DELETE') THEN
      RAISE EXCEPTION 'platform_app must not DELETE %', target;
    END IF;
  END LOOP;
  IF NOT has_table_privilege('platform_app', 'knowledge.chunks', 'DELETE') THEN
    RAISE EXCEPTION 'platform_app must DELETE knowledge.chunks on re-ingest';
  END IF;
END;
$$;

BEGIN;
SELECT platform.set_request_context(
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  '11111111-1111-1111-1111-111111111111',
  'test-subject-a',
  'knowledge-rls-a'
);

INSERT INTO knowledge.collections (id, tenant_id, name, access_scope, scope_rank)
VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c21',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'Knowledge RLS Probe', 'members', 1
);

INSERT INTO knowledge.documents (
  id, tenant_id, collection_id, title, access_scope, scope_rank,
  content_hash, char_count, chunk_count
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c22',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c21',
  'Knowledge RLS Document', 'members', 1, repeat('a', 64), 5, 1
);

INSERT INTO knowledge.chunks (
  id, tenant_id, collection_id, document_id, document_version, chunk_index,
  content, content_hash, char_start, char_end, access_scope, scope_rank
) VALUES (
  'aaaaaaaa-0000-0000-0000-000000000c23',
  'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  'aaaaaaaa-0000-0000-0000-000000000c21',
  'aaaaaaaa-0000-0000-0000-000000000c22',
  1, 0, 'probe', repeat('b', 64), 0, 5, 'members', 1
);

DO $$
DECLARE affected integer;
BEGIN
  BEGIN
    INSERT INTO knowledge.collections (tenant_id, name, access_scope, scope_rank)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Knowledge RLS Probe', 'members', 1);
    RAISE EXCEPTION 'Duplicate collection name was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- Scope label and denormalized rank can never drift apart.
  BEGIN
    INSERT INTO knowledge.collections (tenant_id, name, access_scope, scope_rank)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Rank drift', 'managers', 1);
    RAISE EXCEPTION 'Scope/rank mismatch was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO knowledge.chunks (
      tenant_id, collection_id, document_id, document_version, chunk_index,
      content, content_hash, char_start, char_end, access_scope, scope_rank
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c21',
      'aaaaaaaa-0000-0000-0000-000000000c22',
      1, 0, 'dupe', repeat('c', 64), 0, 4, 'members', 1
    );
    RAISE EXCEPTION 'Duplicate chunk index was allowed';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- An embedding model label without an embedding is incoherent.
  BEGIN
    INSERT INTO knowledge.chunks (
      tenant_id, collection_id, document_id, document_version, chunk_index,
      content, content_hash, char_start, char_end, access_scope, scope_rank,
      embedding_model
    ) VALUES (
      'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      'aaaaaaaa-0000-0000-0000-000000000c21',
      'aaaaaaaa-0000-0000-0000-000000000c22',
      1, 1, 'probe', repeat('d', 64), 0, 5, 'members', 1, 'probe-model'
    );
    RAISE EXCEPTION 'Embedding model without embedding was allowed';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  BEGIN
    DELETE FROM knowledge.collections
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c21';
    RAISE EXCEPTION 'Collection was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Collection was deletable by runtime role' THEN RAISE; END IF;
  END;

  BEGIN
    DELETE FROM knowledge.documents
    WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c22';
    RAISE EXCEPTION 'Document was deletable by runtime role';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Document was deletable by runtime role' THEN RAISE; END IF;
  END;

  -- Chunk replacement (re-ingest/delete) is the one runtime DELETE.
  INSERT INTO knowledge.chunks (
    id, tenant_id, collection_id, document_id, document_version, chunk_index,
    content, content_hash, char_start, char_end, access_scope, scope_rank
  ) VALUES (
    'aaaaaaaa-0000-0000-0000-000000000c24',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'aaaaaaaa-0000-0000-0000-000000000c21',
    'aaaaaaaa-0000-0000-0000-000000000c22',
    1, 1, 'temp', repeat('e', 64), 5, 9, 'members', 1
  );
  DELETE FROM knowledge.chunks
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c24';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 1 THEN RAISE EXCEPTION 'Own chunk delete affected % rows', affected; END IF;
END;
$$;
COMMIT;

BEGIN;
SELECT platform.set_request_context(
  'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
  '22222222-2222-2222-2222-222222222222',
  'test-subject-b',
  'knowledge-rls-b'
);

DO $$
DECLARE visible_count integer;
DECLARE affected integer;
BEGIN
  SELECT count(*) INTO visible_count FROM knowledge.collections
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c21';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A collection'; END IF;

  SELECT count(*) INTO visible_count FROM knowledge.documents
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c22';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A document'; END IF;

  SELECT count(*) INTO visible_count FROM knowledge.chunks
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c23';
  IF visible_count <> 0 THEN RAISE EXCEPTION 'Tenant B can read Tenant A chunk'; END IF;

  UPDATE knowledge.collections SET access_scope = 'members', scope_rank = 1
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c21';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B updated Tenant A collection'; END IF;

  DELETE FROM knowledge.chunks
  WHERE id = 'aaaaaaaa-0000-0000-0000-000000000c23';
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'Tenant B deleted Tenant A chunk'; END IF;

  -- Tenant-qualified FK: B cannot ingest into A's collection.
  BEGIN
    INSERT INTO knowledge.documents (
      tenant_id, collection_id, title, access_scope, scope_rank, content_hash
    ) VALUES (
      'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      'aaaaaaaa-0000-0000-0000-000000000c21',
      'Cross-tenant document', 'members', 1, repeat('f', 64)
    );
    RAISE EXCEPTION 'Cross-tenant document was allowed';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Cross-tenant document was allowed' THEN RAISE; END IF;
  END;

  BEGIN
    INSERT INTO knowledge.collections (tenant_id, name, access_scope, scope_rank)
    VALUES ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Forged collection', 'members', 1);
    RAISE EXCEPTION 'Tenant B wrote a collection owned by Tenant A';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM = 'Tenant B wrote a collection owned by Tenant A' THEN RAISE; END IF;
  END;
END;
$$;
COMMIT;
