import { randomUUID } from 'node:crypto';
import {
  type CommandExecutor,
  type CommandResult,
  type TenantRequestContext,
} from '@platform/command-execution';
import {
  CompiledQuery,
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import {
  buildKnowledgeSearchQuery,
  callerScopeRank,
  chunkDocument,
  DEFAULT_MIN_SCORE,
  DEFAULT_SEARCH_LIMIT,
  effectiveAccessScope,
  isKnowledgeAccessScope,
  KNOWLEDGE_SCOPE_RANK,
  KnowledgeError,
  MAX_SEARCH_LIMIT,
  scanForInjection,
  sha256Hex,
  toVectorLiteral,
  type Embedder,
  type KnowledgeAccessScope,
  type KnowledgeSearchHit,
  type KnowledgeSearchOutcome,
} from '@platform/knowledge';

/**
 * Knowledge ingestion and retrieval (workstream 10, first increment).
 *
 * Writes are canonical commands (RBAC/OPA/idempotency/audit/outbox through
 * CommandExecutor): collection create and scope changes and document
 * deletion are knowledge.manage/HIGH and park for second-person approval;
 * document ingest/re-ingest is knowledge.write/MEDIUM. Chunking is
 * deterministic (@platform/knowledge); re-ingest replaces all chunks and
 * bumps the document version in the same transaction, deletion removes all
 * chunks and leaves a content-free tombstone plus the
 * knowledge.document.deleted event for downstream propagation.
 *
 * Retrieval is access-scoped in SQL: tenant, caller scope rank (from
 * knowledge.read/write/manage), collection scope/state and document
 * scope/state are WHERE predicates (buildKnowledgeSearchQuery), with RLS as
 * the final boundary. Every hit carries a citation (document/chunk/version/
 * score) and is marked untrusted document content; below the relevance
 * threshold the outcome is an explicit refusal, never an invented answer.
 *
 * Embeddings: only an injected embedder is used. With none configured the
 * platform is keyword-only and labels responses as such; the deterministic
 * fake embedder is labelled in every response and in embedding_model, and
 * the API config refuses it in production. No provider key is fabricated.
 */

export interface KnowledgeCollectionRecord {
  id: string;
  name: string;
  description: string | null;
  accessScope: KnowledgeAccessScope;
  status: 'active' | 'archived';
  documentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeDocumentRecord {
  id: string;
  collectionId: string;
  title: string;
  sourceType: string;
  language: string;
  accessScope: KnowledgeAccessScope;
  effectiveScope: KnowledgeAccessScope;
  status: 'ready' | 'deleted';
  version: number;
  contentHash: string;
  charCount: number;
  chunkCount: number;
  embeddingModel: string | null;
  ingestedAt: string;
  updatedAt: string;
}

interface PreparedChunk {
  index: number;
  content: string;
  contentHash: string;
  charStart: number;
  charEnd: number;
  injectionSuspected: boolean;
  embeddingLiteral: string | null;
}

interface SearchRow {
  chunkId: string;
  documentId: string;
  collectionId: string;
  chunkIndex: number;
  content: string;
  charStart: number;
  charEnd: number;
  accessScope: KnowledgeAccessScope;
  injectionSuspected: boolean;
  documentTitle: string;
  documentVersion: number;
  keywordScore: number;
  vectorScore: number | null;
  score: number;
}

/** Storage port so unit tests can fake persistence without a database. */
export interface KnowledgeStore {
  collectionById(
    context: TenantRequestContext,
    collectionId: string,
  ): Promise<KnowledgeCollectionRecord | null>;
  documentById(
    context: TenantRequestContext,
    documentId: string,
  ): Promise<KnowledgeDocumentRecord | null>;
  listCollections(
    context: TenantRequestContext,
    callerRank: number,
  ): Promise<KnowledgeCollectionRecord[]>;
  listDocuments(
    context: TenantRequestContext,
    callerRank: number,
    collectionId: string | undefined,
  ): Promise<KnowledgeDocumentRecord[]>;
  search(
    context: TenantRequestContext,
    input: {
      callerRank: number;
      query: string;
      queryVectorLiteral: string | null;
      collectionIds: readonly string[] | undefined;
      limit: number;
      minScore: number;
    },
  ): Promise<SearchRow[]>;
  recordSearchEvidence(
    context: TenantRequestContext,
    evidence: {
      traceId: string;
      outcome: 'hits' | 'refused';
      hitCount: number;
      embeddingModel: string | null;
    },
  ): Promise<void>;
  createCollection(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: {
      id: string;
      name: string;
      description: string | null;
      accessScope: KnowledgeAccessScope;
    },
  ): Promise<KnowledgeCollectionRecord>;
  ingestDocument(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: {
      documentId: string;
      collectionId: string;
      title: string;
      sourceType: string;
      language: string;
      accessScope: KnowledgeAccessScope;
      effectiveScope: KnowledgeAccessScope;
      contentHash: string;
      charCount: number;
      embeddingModel: string | null;
      chunks: readonly PreparedChunk[];
      /** Null for a new document; the version being replaced on re-ingest. */
      replaceVersion: number | null;
    },
  ): Promise<KnowledgeDocumentRecord>;
  deleteDocument(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    documentId: string,
  ): Promise<{ chunksRemoved: number }>;
  setCollectionScope(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    collectionId: string,
    accessScope: KnowledgeAccessScope,
  ): Promise<{ documentsUpdated: number; chunksUpdated: number }>;
  setDocumentScope(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    documentId: string,
    accessScope: KnowledgeAccessScope,
    effectiveScope: KnowledgeAccessScope,
  ): Promise<{ chunksUpdated: number }>;
  recordIngestUsage(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: {
      documentId: string;
      chunkCount: number;
      language: string;
      embeddingModel: string | null;
      idempotencyKey: string;
    },
  ): Promise<void>;
}

export interface IngestDocumentInput {
  collectionId: string;
  title: string;
  content: string;
  accessScope?: KnowledgeAccessScope | undefined;
  language?: string | undefined;
  sourceType?: string | undefined;
}

const LANGUAGES = new Set(['en', 'ar', 'mixed', 'unknown']);
const SOURCE_TYPES = new Set(['text', 'markdown']);

export class KnowledgeService {
  private readonly store: KnowledgeStore;

  public constructor(
    database: PlatformDatabase,
    private readonly commands: CommandExecutor,
    private readonly embedder: Embedder | null,
    store?: KnowledgeStore,
  ) {
    this.store = store ?? new SqlKnowledgeStore(database);
  }

  public async listCollections(context: TenantRequestContext) {
    this.require(context, 'knowledge.read');
    return {
      collections: await this.store.listCollections(context, callerScopeRank(context.permissions)),
    };
  }

  public async listDocuments(context: TenantRequestContext, collectionId?: string) {
    this.require(context, 'knowledge.read');
    return {
      documents: await this.store.listDocuments(
        context,
        callerScopeRank(context.permissions),
        collectionId,
      ),
    };
  }

  public async getDocument(context: TenantRequestContext, documentId: string) {
    this.require(context, 'knowledge.read');
    const document = await this.store.documentById(context, documentId);
    // Out-of-scope and missing are indistinguishable: no existence leak.
    if (
      !document ||
      KNOWLEDGE_SCOPE_RANK[document.effectiveScope] > callerScopeRank(context.permissions)
    )
      throw new KnowledgeError('document_not_found', 'Document was not found');
    return { document };
  }

  public async createCollection(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: {
      name: string;
      description?: string | undefined;
      accessScope?: KnowledgeAccessScope | undefined;
    },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 160)
      throw new KnowledgeError('invalid_input', 'Collection name must be 1-160 characters');
    const accessScope = this.parseScope(input.accessScope, 'members');
    const collectionId = randomUUID();
    return this.commands.execute(
      {
        action: 'knowledge.collection.create',
        permission: 'knowledge.manage',
        risk: 'HIGH',
        resourceIdentity: 'generated',
        resource: () => ({ type: 'knowledge.collection', id: collectionId }),
        event: {
          type: 'knowledge.collection.created',
          data: (_input, result) => result,
          dedupeKey: () => `knowledge.collection.created:${idempotencyKey.trim()}`,
        },
        execute: async (transaction) => {
          const collection = await this.store.createCollection(transaction, context, {
            id: collectionId,
            name,
            description: input.description?.trim() || null,
            accessScope,
          });
          return { ...collection };
        },
      },
      {
        context,
        input: { name, accessScope },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async setCollectionScope(
    context: TenantRequestContext,
    idempotencyKey: string,
    collectionId: string,
    accessScope: KnowledgeAccessScope,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const scope = this.parseScope(accessScope, 'members');
    const collection = await this.store.collectionById(context, collectionId);
    if (!collection) throw new KnowledgeError('collection_not_found', 'Collection was not found');
    return this.commands.execute(
      {
        action: 'knowledge.collection.set_scope',
        permission: 'knowledge.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'knowledge.collection', id: collectionId }),
        event: {
          type: 'knowledge.collection.scope_changed',
          data: (_input, result) => result,
          dedupeKey: () => `knowledge.collection.scope_changed:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({ accessScope: collection.accessScope }),
          afterState: (_input, result) => result,
        },
        execute: async (transaction) => {
          const updated = await this.store.setCollectionScope(
            transaction,
            context,
            collectionId,
            scope,
          );
          return { collectionId, accessScope: scope, ...updated };
        },
      },
      {
        context,
        input: { collectionId, accessScope: scope },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async ingestDocument(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: IngestDocumentInput,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const prepared = await this.prepareIngest(context, input);
    const documentId = randomUUID();
    return this.runIngestCommand(context, idempotencyKey, {
      action: 'knowledge.document.ingest',
      eventType: 'knowledge.document.ingested',
      documentId,
      resourceIdentity: 'generated',
      replaceVersion: null,
      prepared,
      approvalId,
    });
  }

  public async reingestDocument(
    context: TenantRequestContext,
    idempotencyKey: string,
    documentId: string,
    input: {
      title?: string | undefined;
      content: string;
      accessScope?: KnowledgeAccessScope | undefined;
    },
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const existing = await this.store.documentById(context, documentId);
    if (
      !existing ||
      KNOWLEDGE_SCOPE_RANK[existing.effectiveScope] > callerScopeRank(context.permissions)
    )
      throw new KnowledgeError('document_not_found', 'Document was not found');
    if (existing.status === 'deleted')
      throw new KnowledgeError('document_deleted', 'A deleted document cannot be re-ingested');
    const prepared = await this.prepareIngest(context, {
      collectionId: existing.collectionId,
      title: input.title ?? existing.title,
      content: input.content,
      accessScope: input.accessScope ?? existing.accessScope,
      language: existing.language,
      sourceType: existing.sourceType,
    });
    return this.runIngestCommand(context, idempotencyKey, {
      action: 'knowledge.document.reingest',
      eventType: 'knowledge.document.reingested',
      documentId,
      resourceIdentity: 'target',
      replaceVersion: existing.version,
      prepared,
      approvalId,
    });
  }

  public async setDocumentScope(
    context: TenantRequestContext,
    idempotencyKey: string,
    documentId: string,
    accessScope: KnowledgeAccessScope,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const scope = this.parseScope(accessScope, 'members');
    const document = await this.store.documentById(context, documentId);
    if (!document) throw new KnowledgeError('document_not_found', 'Document was not found');
    const collection = await this.store.collectionById(context, document.collectionId);
    if (!collection) throw new KnowledgeError('collection_not_found', 'Collection was not found');
    const effective = effectiveAccessScope(collection.accessScope, scope);
    return this.commands.execute(
      {
        action: 'knowledge.document.set_scope',
        permission: 'knowledge.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'knowledge.document', id: documentId }),
        event: {
          type: 'knowledge.document.scope_changed',
          data: (_input, result) => result,
          dedupeKey: () => `knowledge.document.scope_changed:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({ accessScope: document.accessScope }),
          afterState: (_input, result) => result,
        },
        execute: async (transaction) => {
          const updated = await this.store.setDocumentScope(
            transaction,
            context,
            documentId,
            scope,
            effective,
          );
          return { documentId, accessScope: scope, effectiveScope: effective, ...updated };
        },
      },
      {
        context,
        input: { documentId, accessScope: scope },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async deleteDocument(
    context: TenantRequestContext,
    idempotencyKey: string,
    documentId: string,
    approvalId?: string,
  ): Promise<CommandResult<Record<string, unknown>>> {
    const document = await this.store.documentById(context, documentId);
    if (!document) throw new KnowledgeError('document_not_found', 'Document was not found');
    if (document.status === 'deleted')
      throw new KnowledgeError('document_deleted', 'Document is already deleted');
    return this.commands.execute(
      {
        action: 'knowledge.document.delete',
        permission: 'knowledge.manage',
        risk: 'HIGH',
        resource: () => ({ type: 'knowledge.document', id: documentId }),
        event: {
          type: 'knowledge.document.deleted',
          data: (_input, result) => result,
          dedupeKey: () => `knowledge.document.deleted:${idempotencyKey.trim()}`,
        },
        audit: {
          beforeState: () => ({
            title: document.title,
            version: document.version,
            chunkCount: document.chunkCount,
            contentHash: document.contentHash,
          }),
          afterState: (_input, result) => result,
        },
        execute: async (transaction) => {
          const { chunksRemoved } = await this.store.deleteDocument(
            transaction,
            context,
            documentId,
          );
          return {
            documentId,
            collectionId: document.collectionId,
            version: document.version,
            chunksRemoved,
            status: 'deleted',
          };
        },
      },
      {
        context,
        input: { documentId },
        idempotencyKey,
        ...(approvalId ? { approvalId } : {}),
      },
    );
  }

  public async search(
    context: TenantRequestContext,
    input: {
      query: string;
      collectionIds?: readonly string[] | undefined;
      limit?: number | undefined;
      minScore?: number | undefined;
    },
  ): Promise<KnowledgeSearchOutcome & { traceId: string }> {
    this.require(context, 'knowledge.read');
    const query = input.query.trim();
    if (query.length < 1 || query.length > 1000)
      throw new KnowledgeError('invalid_input', 'Query must be 1-1000 characters');
    const limit = Math.min(Math.max(input.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
    const minScore = input.minScore ?? DEFAULT_MIN_SCORE;
    if (!(minScore >= 0 && minScore <= 1))
      throw new KnowledgeError('invalid_input', 'minScore must be between 0 and 1');

    const started = performance.now();
    const traceId = randomUUID();
    let queryVectorLiteral: string | null = null;
    if (this.embedder) {
      const [vector] = await this.embedder.embed([query]);
      queryVectorLiteral = vector ? toVectorLiteral(vector) : null;
    }
    const rows = await this.store.search(context, {
      callerRank: callerScopeRank(context.permissions),
      query,
      queryVectorLiteral,
      collectionIds: input.collectionIds,
      limit,
      minScore,
    });
    const hits: KnowledgeSearchHit[] = rows.map((row) => ({
      content: row.content,
      accessScope: row.accessScope,
      injectionSuspected: row.injectionSuspected,
      trust: 'untrusted_document_content',
      citation: {
        documentId: row.documentId,
        documentTitle: row.documentTitle,
        documentVersion: row.documentVersion,
        chunkId: row.chunkId,
        chunkIndex: row.chunkIndex,
        collectionId: row.collectionId,
        charStart: row.charStart,
        charEnd: row.charEnd,
        score: row.score,
        keywordScore: row.keywordScore,
        vectorScore: row.vectorScore,
      },
    }));
    await this.store.recordSearchEvidence(context, {
      traceId,
      outcome: hits.length > 0 ? 'hits' : 'refused',
      hitCount: hits.length,
      embeddingModel: this.embedder?.modelId ?? null,
    });
    return {
      traceId,
      hits,
      refused: hits.length === 0,
      refusalReason: hits.length === 0 ? 'no_relevant_knowledge' : null,
      embedding: {
        configured: this.embedder !== null,
        modelId: this.embedder?.modelId ?? null,
        fake: this.embedder?.isFake ?? false,
      },
      latencyMs: performance.now() - started,
    };
  }

  private async prepareIngest(context: TenantRequestContext, input: IngestDocumentInput) {
    this.require(context, 'knowledge.write');
    const title = input.title.trim();
    if (title.length < 1 || title.length > 300)
      throw new KnowledgeError('invalid_input', 'Title must be 1-300 characters');
    const language = input.language ?? 'unknown';
    if (!LANGUAGES.has(language))
      throw new KnowledgeError('invalid_input', 'language must be en, ar, mixed or unknown');
    const sourceType = input.sourceType ?? 'text';
    if (!SOURCE_TYPES.has(sourceType))
      throw new KnowledgeError('invalid_input', 'sourceType must be text or markdown');
    const accessScope = this.parseScope(input.accessScope, 'members');

    const collection = await this.store.collectionById(context, input.collectionId);
    if (!collection) throw new KnowledgeError('collection_not_found', 'Collection was not found');
    if (collection.status === 'archived')
      throw new KnowledgeError('collection_archived', 'Collection is archived');
    // A writer cannot ingest into a collection they cannot read: scope is
    // checked against the caller's permissions, not just the document label.
    if (KNOWLEDGE_SCOPE_RANK[collection.accessScope] > callerScopeRank(context.permissions))
      throw new KnowledgeError(
        'permission_denied',
        `Collection requires ${collection.accessScope} access`,
      );

    const { normalizedText, chunks } = chunkDocument(input.content);
    const embeddings = this.embedder
      ? await this.embedder.embed(chunks.map((chunk) => chunk.content))
      : chunks.map(() => null);
    const preparedChunks: PreparedChunk[] = chunks.map((chunk, index) => {
      const vector = embeddings[index] ?? null;
      return {
        index: chunk.index,
        content: chunk.content,
        contentHash: chunk.contentHash,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
        injectionSuspected: scanForInjection(chunk.content).suspected,
        embeddingLiteral: vector ? toVectorLiteral(vector) : null,
      };
    });
    return {
      collection,
      title,
      language,
      sourceType,
      accessScope,
      effectiveScope: effectiveAccessScope(collection.accessScope, accessScope),
      contentHash: sha256Hex(normalizedText),
      charCount: normalizedText.length,
      chunks: preparedChunks,
      embeddingModel: this.embedder?.modelId ?? null,
    };
  }

  private async runIngestCommand(
    context: TenantRequestContext,
    idempotencyKey: string,
    input: {
      action: string;
      eventType: string;
      documentId: string;
      resourceIdentity: 'generated' | 'target';
      replaceVersion: number | null;
      prepared: Awaited<ReturnType<KnowledgeService['prepareIngest']>>;
      approvalId: string | undefined;
    },
  ): Promise<CommandResult<Record<string, unknown>>> {
    const { prepared } = input;
    return await this.commands.execute(
      {
        action: input.action,
        permission: 'knowledge.write',
        risk: 'MEDIUM',
        resourceIdentity: input.resourceIdentity,
        resource: () => ({ type: 'knowledge.document', id: input.documentId }),
        event: {
          type: input.eventType,
          data: (_commandInput, result) => result,
          dedupeKey: () => `${input.eventType}:${idempotencyKey.trim()}`,
        },
        // Audit/event carry metadata only, never document content.
        audit: { afterState: (_commandInput, result) => result },
        execute: async (transaction) => {
          const document = await this.store.ingestDocument(transaction, context, {
            documentId: input.documentId,
            collectionId: prepared.collection.id,
            title: prepared.title,
            sourceType: prepared.sourceType,
            language: prepared.language,
            accessScope: prepared.accessScope,
            effectiveScope: prepared.effectiveScope,
            contentHash: prepared.contentHash,
            charCount: prepared.charCount,
            embeddingModel: prepared.embeddingModel,
            chunks: prepared.chunks,
            replaceVersion: input.replaceVersion,
          });
          await this.store.recordIngestUsage(transaction, context, {
            documentId: document.id,
            chunkCount: document.chunkCount,
            language: prepared.language,
            embeddingModel: prepared.embeddingModel,
            idempotencyKey: `knowledge-ingest:${idempotencyKey.trim()}`,
          });
          return {
            ...document,
            embedding: {
              configured: this.embedder !== null,
              modelId: prepared.embeddingModel,
              fake: this.embedder?.isFake ?? false,
            },
          };
        },
      },
      {
        context,
        // Fingerprint binds the content hash, not the content itself.
        input: {
          collectionId: prepared.collection.id,
          title: prepared.title,
          accessScope: prepared.accessScope,
          contentHash: prepared.contentHash,
          charCount: prepared.charCount,
        },
        idempotencyKey,
        ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      },
    );
  }

  private require(context: TenantRequestContext, permission: string): void {
    if (!context.permissions.includes(permission))
      throw new KnowledgeError('permission_denied', `${permission} permission is required`);
  }

  private parseScope(
    value: KnowledgeAccessScope | undefined,
    fallback: KnowledgeAccessScope,
  ): KnowledgeAccessScope {
    if (value === undefined) return fallback;
    if (!isKnowledgeAccessScope(value))
      throw new KnowledgeError('invalid_input', 'accessScope must be members, managers or admins');
    return value;
  }
}

/* ------------------------------------------------------------------ */
/* SQL store (tenant transaction + RLS on every operation)             */
/* ------------------------------------------------------------------ */

const SCOPE_BY_RANK: Record<number, KnowledgeAccessScope> = {
  1: 'members',
  2: 'managers',
  3: 'admins',
};

interface CollectionRow {
  id: string;
  name: string;
  description: string | null;
  access_scope: KnowledgeAccessScope;
  status: 'active' | 'archived';
  document_count: number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface DocumentRow {
  id: string;
  collection_id: string;
  title: string;
  source_type: string;
  language: string;
  access_scope: KnowledgeAccessScope;
  scope_rank: number;
  status: 'ready' | 'deleted';
  version: number;
  content_hash: string;
  char_count: number;
  chunk_count: number;
  embedding_model: string | null;
  ingested_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toCollection(row: CollectionRow): KnowledgeCollectionRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    accessScope: row.access_scope,
    status: row.status,
    documentCount: Number(row.document_count),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toDocument(row: DocumentRow): KnowledgeDocumentRecord {
  return {
    id: row.id,
    collectionId: row.collection_id,
    title: row.title,
    sourceType: row.source_type,
    language: row.language,
    accessScope: row.access_scope,
    effectiveScope: SCOPE_BY_RANK[row.scope_rank] ?? 'admins',
    status: row.status,
    version: row.version,
    contentHash: row.content_hash,
    charCount: row.char_count,
    chunkCount: row.chunk_count,
    embeddingModel: row.embedding_model,
    ingestedAt: iso(row.ingested_at),
    updatedAt: iso(row.updated_at),
  };
}

class SqlKnowledgeStore implements KnowledgeStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async collectionById(context: TenantRequestContext, collectionId: string) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<CollectionRow>`
        select collection.*,
          (select count(*)::int from knowledge.documents document
            where document.tenant_id = collection.tenant_id
              and document.collection_id = collection.id
              and document.status = 'ready') as document_count
        from knowledge.collections collection
        where collection.id = ${collectionId}::uuid`.execute(transaction);
      const row = result.rows[0];
      return row ? toCollection(row) : null;
    });
  }

  public async documentById(context: TenantRequestContext, documentId: string) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<DocumentRow>`
        select * from knowledge.documents where id = ${documentId}::uuid`.execute(transaction);
      const row = result.rows[0];
      return row ? toDocument(row) : null;
    });
  }

  public async listCollections(context: TenantRequestContext, callerRank: number) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<CollectionRow>`
        select collection.*,
          (select count(*)::int from knowledge.documents document
            where document.tenant_id = collection.tenant_id
              and document.collection_id = collection.id
              and document.status = 'ready') as document_count
        from knowledge.collections collection
        where collection.scope_rank <= ${callerRank}
        order by collection.name`.execute(transaction);
      return result.rows.map(toCollection);
    });
  }

  public async listDocuments(
    context: TenantRequestContext,
    callerRank: number,
    collectionId: string | undefined,
  ) {
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await sql<DocumentRow>`
        select document.* from knowledge.documents document
        join knowledge.collections collection
          on collection.tenant_id = document.tenant_id
         and collection.id = document.collection_id
        where document.status = 'ready'
          and document.scope_rank <= ${callerRank}
          and collection.scope_rank <= ${callerRank}
          and collection.status = 'active'
          ${collectionId ? sql`and document.collection_id = ${collectionId}::uuid` : sql``}
        order by document.updated_at desc
        limit 200`.execute(transaction);
      return result.rows.map(toDocument);
    });
  }

  public async search(
    context: TenantRequestContext,
    input: Parameters<KnowledgeStore['search']>[1],
  ): Promise<SearchRow[]> {
    const query = buildKnowledgeSearchQuery({
      tenantId: context.tenantId,
      callerScopeRank: input.callerRank,
      query: input.query,
      queryVectorLiteral: input.queryVectorLiteral,
      collectionIds: input.collectionIds,
      limit: input.limit,
      minScore: input.minScore,
    });
    return withTenantTransaction(this.database, context, async (transaction) => {
      const result = await transaction.executeQuery<{
        chunk_id: string;
        document_id: string;
        collection_id: string;
        chunk_index: number;
        content: string;
        char_start: number;
        char_end: number;
        access_scope: KnowledgeAccessScope;
        injection_suspected: boolean;
        document_title: string;
        document_version: number;
        keyword_score: number;
        vector_score: number | null;
        score: number;
      }>(CompiledQuery.raw(query.text, query.values));
      return result.rows.map((row) => ({
        chunkId: row.chunk_id,
        documentId: row.document_id,
        collectionId: row.collection_id,
        chunkIndex: row.chunk_index,
        content: row.content,
        charStart: row.char_start,
        charEnd: row.char_end,
        accessScope: row.access_scope,
        injectionSuspected: row.injection_suspected,
        documentTitle: row.document_title,
        documentVersion: row.document_version,
        keywordScore: Number(row.keyword_score),
        vectorScore: row.vector_score === null ? null : Number(row.vector_score),
        score: Number(row.score),
      }));
    });
  }

  public async recordSearchEvidence(
    context: TenantRequestContext,
    evidence: Parameters<KnowledgeStore['recordSearchEvidence']>[1],
  ): Promise<void> {
    await withTenantTransaction(this.database, context, async (transaction) => {
      await sql`insert into platform.audit_log (
          tenant_id, actor_type, actor_id, action, resource_type, resource_id,
          request_id, correlation_id, metadata
        ) values (
          ${context.tenantId}::uuid, ${context.actorType}, ${context.actorId}::uuid,
          'knowledge.search', 'knowledge.search', ${evidence.traceId},
          ${context.requestId}, ${context.correlationId},
          ${JSON.stringify({
            traceId: evidence.traceId,
            outcome: evidence.outcome,
            hitCount: evidence.hitCount,
            embeddingModel: evidence.embeddingModel,
          })}::jsonb
        )`.execute(transaction);
      await sql`insert into platform.usage_records (
          tenant_id, meter_key, meter_version, quantity, unit, occurred_at,
          source_type, source_id, resource_type, resource_id, correlation_id,
          causation_id, idempotency_key, bounded_metadata
        ) values (
          ${context.tenantId}::uuid, 'knowledge.search', 1, 1, 'search', now(),
          'KNOWLEDGE_SEARCH', ${evidence.traceId}, 'knowledge.search', ${evidence.traceId},
          ${context.correlationId}, ${evidence.traceId},
          ${`knowledge-search:${evidence.traceId}`},
          ${JSON.stringify({
            outcome: evidence.outcome,
            embedding_model: evidence.embeddingModel ?? 'none',
            hit_count: evidence.hitCount,
          })}::jsonb
        ) on conflict (tenant_id, meter_key, meter_version, idempotency_key) do nothing`.execute(
        transaction,
      );
    });
  }

  public async createCollection(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: Parameters<KnowledgeStore['createCollection']>[2],
  ): Promise<KnowledgeCollectionRecord> {
    const result = await sql<CollectionRow>`
      insert into knowledge.collections (
        id, tenant_id, name, description, access_scope, scope_rank, created_by_user_id
      ) values (
        ${input.id}::uuid, ${context.tenantId}::uuid, ${input.name}, ${input.description},
        ${input.accessScope}, ${KNOWLEDGE_SCOPE_RANK[input.accessScope]},
        ${context.actorId}::uuid
      ) returning *, 0 as document_count`.execute(transaction);
    const row = result.rows[0];
    if (!row) throw new KnowledgeError('invalid_input', 'Collection could not be created');
    return toCollection(row);
  }

  public async ingestDocument(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: Parameters<KnowledgeStore['ingestDocument']>[2],
  ): Promise<KnowledgeDocumentRecord> {
    let documentRow: DocumentRow | undefined;
    if (input.replaceVersion === null) {
      const result = await sql<DocumentRow>`
        insert into knowledge.documents (
          id, tenant_id, collection_id, title, source_type, language,
          access_scope, scope_rank, status, version, content_hash, char_count,
          chunk_count, embedding_model, created_by_user_id, ingested_at
        ) values (
          ${input.documentId}::uuid, ${context.tenantId}::uuid, ${input.collectionId}::uuid,
          ${input.title}, ${input.sourceType}, ${input.language}, ${input.accessScope},
          ${KNOWLEDGE_SCOPE_RANK[input.effectiveScope]}, 'ready', 1, ${input.contentHash},
          ${input.charCount}, ${input.chunks.length}, ${input.embeddingModel},
          ${context.actorId}::uuid, now()
        ) returning *`.execute(transaction);
      documentRow = result.rows[0];
    } else {
      // Atomic re-ingest: version guard makes a concurrent re-ingest conflict
      // instead of interleaving chunks from two versions.
      const result = await sql<DocumentRow>`
        update knowledge.documents set
          title = ${input.title},
          access_scope = ${input.accessScope},
          scope_rank = ${KNOWLEDGE_SCOPE_RANK[input.effectiveScope]},
          version = version + 1,
          content_hash = ${input.contentHash},
          char_count = ${input.charCount},
          chunk_count = ${input.chunks.length},
          embedding_model = ${input.embeddingModel},
          ingested_at = now()
        where id = ${input.documentId}::uuid
          and version = ${input.replaceVersion}
          and status = 'ready'
        returning *`.execute(transaction);
      documentRow = result.rows[0];
      if (!documentRow)
        throw new KnowledgeError(
          'invalid_input',
          'Document changed since it was read; retry the re-ingest',
        );
      await sql`delete from knowledge.chunks
        where document_id = ${input.documentId}::uuid`.execute(transaction);
    }
    if (!documentRow) throw new KnowledgeError('invalid_input', 'Document could not be ingested');

    for (const chunk of input.chunks) {
      await sql`insert into knowledge.chunks (
          tenant_id, collection_id, document_id, document_version, chunk_index,
          content, content_hash, char_start, char_end, access_scope, scope_rank,
          injection_suspected, embedding, embedding_model
        ) values (
          ${context.tenantId}::uuid, ${input.collectionId}::uuid, ${input.documentId}::uuid,
          ${documentRow.version}, ${chunk.index}, ${chunk.content}, ${chunk.contentHash},
          ${chunk.charStart}, ${chunk.charEnd}, ${input.effectiveScope},
          ${KNOWLEDGE_SCOPE_RANK[input.effectiveScope]}, ${chunk.injectionSuspected},
          ${chunk.embeddingLiteral}::vector, ${input.embeddingModel}
        )`.execute(transaction);
    }
    return toDocument(documentRow);
  }

  public async deleteDocument(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    documentId: string,
  ): Promise<{ chunksRemoved: number }> {
    void context;
    const removed = await sql`
      delete from knowledge.chunks where document_id = ${documentId}::uuid`.execute(transaction);
    // Content-free tombstone: title and counts cleared, hash retained so the
    // deletion itself stays auditable without retaining the content.
    await sql`update knowledge.documents set
        status = 'deleted', title = '[deleted]', char_count = 0, chunk_count = 0,
        embedding_model = null, deleted_at = now()
      where id = ${documentId}::uuid and status = 'ready'`.execute(transaction);
    return { chunksRemoved: Number(removed.numAffectedRows ?? 0) };
  }

  public async setCollectionScope(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    collectionId: string,
    accessScope: KnowledgeAccessScope,
  ): Promise<{ documentsUpdated: number; chunksUpdated: number }> {
    void context;
    const rank = KNOWLEDGE_SCOPE_RANK[accessScope];
    await sql`update knowledge.collections
      set access_scope = ${accessScope}, scope_rank = ${rank}
      where id = ${collectionId}::uuid`.execute(transaction);
    const documents = await sql`
      update knowledge.documents document set scope_rank = greatest(
        ${rank},
        case document.access_scope when 'members' then 1 when 'managers' then 2 else 3 end
      )
      where document.collection_id = ${collectionId}::uuid`.execute(transaction);
    const chunks = await sql`
      update knowledge.chunks chunk set
        scope_rank = document.scope_rank,
        access_scope = case document.scope_rank when 1 then 'members' when 2 then 'managers' else 'admins' end
      from knowledge.documents document
      where document.tenant_id = chunk.tenant_id
        and document.id = chunk.document_id
        and chunk.collection_id = ${collectionId}::uuid`.execute(transaction);
    return {
      documentsUpdated: Number(documents.numAffectedRows ?? 0),
      chunksUpdated: Number(chunks.numAffectedRows ?? 0),
    };
  }

  public async setDocumentScope(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    documentId: string,
    accessScope: KnowledgeAccessScope,
    effectiveScope: KnowledgeAccessScope,
  ): Promise<{ chunksUpdated: number }> {
    void context;
    const rank = KNOWLEDGE_SCOPE_RANK[effectiveScope];
    await sql`update knowledge.documents
      set access_scope = ${accessScope}, scope_rank = ${rank}
      where id = ${documentId}::uuid`.execute(transaction);
    const chunks = await sql`
      update knowledge.chunks
      set access_scope = ${effectiveScope}, scope_rank = ${rank}
      where document_id = ${documentId}::uuid`.execute(transaction);
    return { chunksUpdated: Number(chunks.numAffectedRows ?? 0) };
  }

  public async recordIngestUsage(
    transaction: PlatformTransaction,
    context: TenantRequestContext,
    input: Parameters<KnowledgeStore['recordIngestUsage']>[2],
  ): Promise<void> {
    await sql`insert into platform.usage_records (
        tenant_id, meter_key, meter_version, quantity, unit, occurred_at,
        source_type, source_id, resource_type, resource_id, correlation_id,
        causation_id, idempotency_key, bounded_metadata
      ) values (
        ${context.tenantId}::uuid, 'knowledge.document.ingest', 1, 1, 'document', now(),
        'KNOWLEDGE_INGEST', ${input.documentId}, 'knowledge.document', ${input.documentId},
        ${context.correlationId}, ${input.documentId}, ${input.idempotencyKey},
        ${JSON.stringify({
          embedding_model: input.embeddingModel ?? 'none',
          chunk_count: input.chunkCount,
          language: input.language,
        })}::jsonb
      ) on conflict (tenant_id, meter_key, meter_version, idempotency_key) do nothing`.execute(
      transaction,
    );
  }
}
