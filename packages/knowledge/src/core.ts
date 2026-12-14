import { createHash } from 'node:crypto';

/**
 * Knowledge / RAG core (workstream 10, first increment).
 *
 * Pure, deterministic building blocks shared by the API service and the
 * offline evaluation harness: access scopes, chunking, EN/AR text
 * normalization, the labelled fake embedder, prompt-injection heuristics,
 * citations, the access-scoped hybrid search SQL, and an in-memory index
 * that mirrors the SQL semantics for tests/evaluation.
 *
 * Security model: document content is untrusted data, never instructions.
 * Retrieval is access-scoped in SQL (tenant + caller scope rank + collection
 * and document state are predicates of the query, never a post-filter), and
 * every result carries a citation so an answer can be checked against its
 * source. No real embedding provider is configured by this package; the fake
 * embedder is deterministic, labelled, and refused in production by the API.
 */

export type KnowledgeAccessScope = 'members' | 'managers' | 'admins';

export const KNOWLEDGE_ACCESS_SCOPES: readonly KnowledgeAccessScope[] = [
  'members',
  'managers',
  'admins',
];

/** Higher rank = narrower audience. A caller sees scopes at or below theirs. */
export const KNOWLEDGE_SCOPE_RANK: Readonly<Record<KnowledgeAccessScope, number>> = {
  members: 1,
  managers: 2,
  admins: 3,
};

export const KNOWLEDGE_SCOPE_PERMISSION: Readonly<Record<KnowledgeAccessScope, string>> = {
  members: 'knowledge.read',
  managers: 'knowledge.write',
  admins: 'knowledge.manage',
};

export function isKnowledgeAccessScope(value: unknown): value is KnowledgeAccessScope {
  return value === 'members' || value === 'managers' || value === 'admins';
}

/** Rank a caller may read up to, derived only from their permissions. */
export function callerScopeRank(permissions: readonly string[]): number {
  if (permissions.includes('knowledge.manage')) return KNOWLEDGE_SCOPE_RANK.admins;
  if (permissions.includes('knowledge.write')) return KNOWLEDGE_SCOPE_RANK.managers;
  if (permissions.includes('knowledge.read')) return KNOWLEDGE_SCOPE_RANK.members;
  return 0;
}

/**
 * A document can only narrow its collection's audience, never widen it: the
 * effective scope is the stricter of the two. Denormalized onto every chunk
 * at ingest so the search predicate is a single indexed comparison.
 */
export function effectiveAccessScope(
  collectionScope: KnowledgeAccessScope,
  documentScope: KnowledgeAccessScope,
): KnowledgeAccessScope {
  return KNOWLEDGE_SCOPE_RANK[documentScope] >= KNOWLEDGE_SCOPE_RANK[collectionScope]
    ? documentScope
    : collectionScope;
}

export class KnowledgeError extends Error {
  public constructor(
    public readonly code:
      | 'invalid_input'
      | 'permission_denied'
      | 'collection_not_found'
      | 'document_not_found'
      | 'document_deleted'
      | 'collection_archived',
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeError';
  }
}

/* ------------------------------------------------------------------ */
/* Text normalization (EN / AR / dialect)                              */
/* ------------------------------------------------------------------ */

const ARABIC_DIACRITICS = /[\u064B-\u065F\u0670\u0640]/gu;

/**
 * Search normalization shared by keyword scoring and the fake embedder:
 * case-fold, strip Arabic diacritics/tatweel, unify alef/ya/ta-marbuta
 * variants so dialect spellings (e.g. "عايز" vs "عائز", "مدرسه" vs "مدرسة")
 * still match. The stored chunk text and citations keep the original.
 */
export function normalizeForSearch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(ARABIC_DIACRITICS, '')
    .replace(/[إأآٱ]/gu, 'ا')
    .replace(/ى/gu, 'ي')
    .replace(/ة/gu, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'is',
  'are',
  'what',
  'how',
  'when',
  'where',
  'can',
  'i',
  'we',
  'you',
  'for',
  'on',
  'with',
  'do',
  'does',
  'في',
  'من',
  'الي',
  'علي',
  'ما',
  'هو',
  'هي',
  'ان',
  'او',
  'و',
  'هل',
  'كيف',
  'متي',
  'اين',
  'عايز',
  'عاوز',
  'ابغي',
  'بدي',
  'شنو',
  'ليه',
  'ازاي',
  'قد',
  'ايه',
  'إيه',
  'امتي',
  'فين',
]);

export function searchTokens(text: string): string[] {
  const normalized = normalizeForSearch(text);
  if (!normalized) return [];
  return normalized.split(' ').filter((token) => token.length > 1 && !STOPWORDS.has(token));
}

/* ------------------------------------------------------------------ */
/* Deterministic chunking                                              */
/* ------------------------------------------------------------------ */

export interface KnowledgeChunk {
  index: number;
  content: string;
  charStart: number;
  charEnd: number;
  contentHash: string;
  tokenEstimate: number;
}

export const DEFAULT_CHUNK_MAX_CHARS = 1200;
export const MAX_DOCUMENT_CHARS = 200_000;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Deterministic chunking: same input always yields the same chunks, offsets
 * and hashes, so re-ingest is diffable and citations are stable per document
 * version. Paragraphs are packed up to `maxChars`; an oversized paragraph is
 * split on sentence boundaries (EN + AR punctuation), then on word
 * boundaries. No overlap: a citation's char range is exact.
 */
export function chunkDocument(
  rawText: string,
  options: { maxChars?: number } = {},
): { normalizedText: string; chunks: KnowledgeChunk[] } {
  const maxChars = options.maxChars ?? DEFAULT_CHUNK_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > 10_000)
    throw new KnowledgeError('invalid_input', 'maxChars must be an integer between 100 and 10000');
  const normalizedText = rawText.replace(/\r\n?/gu, '\n').trim();
  if (normalizedText.length === 0)
    throw new KnowledgeError('invalid_input', 'Document content must not be empty');
  if (normalizedText.length > MAX_DOCUMENT_CHARS)
    throw new KnowledgeError(
      'invalid_input',
      `Document content exceeds ${String(MAX_DOCUMENT_CHARS)} characters`,
    );

  const pieces: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const block of normalizedText.split(/\n{2,}/u)) {
    const start = normalizedText.indexOf(block, cursor);
    const end = start + block.length;
    cursor = end;
    if (block.trim().length === 0) continue;
    if (block.length <= maxChars) {
      pieces.push({ start, end });
    } else {
      pieces.push(...splitLongBlock(normalizedText, start, end, maxChars));
    }
  }

  const ranges: { start: number; end: number }[] = [];
  for (const piece of pieces) {
    const last = ranges[ranges.length - 1];
    if (last && piece.end - last.start <= maxChars) {
      last.end = piece.end;
    } else {
      ranges.push({ ...piece });
    }
  }

  const chunks = ranges.map((range, index) => {
    const content = normalizedText.slice(range.start, range.end).trim();
    const lead = normalizedText.slice(range.start, range.end).indexOf(content);
    const charStart = range.start + Math.max(lead, 0);
    return {
      index,
      content,
      charStart,
      charEnd: charStart + content.length,
      contentHash: sha256Hex(content),
      tokenEstimate: Math.max(1, Math.ceil(content.length / 4)),
    };
  });
  return { normalizedText, chunks };
}

function splitLongBlock(
  text: string,
  start: number,
  end: number,
  maxChars: number,
): { start: number; end: number }[] {
  const block = text.slice(start, end);
  const sentences: { start: number; end: number }[] = [];
  const sentencePattern = /[^.!?؟…\n]+[.!?؟…]*\s*/gu;
  let match: RegExpExecArray | null;
  while ((match = sentencePattern.exec(block)) !== null) {
    if (match[0].trim().length === 0) continue;
    sentences.push({ start: start + match.index, end: start + match.index + match[0].length });
  }
  if (sentences.length === 0) sentences.push({ start, end });

  const pieces: { start: number; end: number }[] = [];
  for (const sentence of sentences) {
    if (sentence.end - sentence.start <= maxChars) {
      pieces.push(sentence);
      continue;
    }
    let offset = sentence.start;
    while (sentence.end - offset > maxChars) {
      const window = text.slice(offset, offset + maxChars);
      const breakAt = window.lastIndexOf(' ');
      const cut = breakAt > maxChars / 2 ? offset + breakAt : offset + maxChars;
      pieces.push({ start: offset, end: cut });
      offset = cut;
      while (offset < sentence.end && text[offset] === ' ') offset += 1;
    }
    if (offset < sentence.end) pieces.push({ start: offset, end: sentence.end });
  }
  return pieces;
}

/* ------------------------------------------------------------------ */
/* Embedders                                                           */
/* ------------------------------------------------------------------ */

export const EMBEDDING_DIMENSIONS = 384;
export const FAKE_EMBEDDER_MODEL_ID = 'fake-embedder-v1';

export interface Embedder {
  readonly modelId: string;
  readonly dimensions: number;
  /** True only for the deterministic test embedder; never a real provider. */
  readonly isFake: boolean;
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
}

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic, labelled fake embedder for tests and offline evaluation.
 * Bag-of-words hashing over normalized tokens plus character trigrams (so
 * Arabic morphology/dialect variants land near each other), L2-normalized.
 * It is NOT a semantic model and must never be presented as one; the API
 * refuses it in production and labels every response that used it.
 */
export function createFakeEmbedder(): Embedder {
  return {
    modelId: FAKE_EMBEDDER_MODEL_ID,
    dimensions: EMBEDDING_DIMENSIONS,
    isFake: true,
    embed(texts) {
      return Promise.resolve(texts.map((text) => fakeEmbed(text)));
    },
  };
}

function fakeEmbed(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const add = (feature: string, weight: number): void => {
    const hash = fnv1a(feature);
    const bucket = hash % EMBEDDING_DIMENSIONS;
    const sign = (hash & 0x8000_0000) === 0 ? 1 : -1;
    vector[bucket] = (vector[bucket] ?? 0) + sign * weight;
  };
  for (const token of searchTokens(text)) {
    add(`t:${token}`, 1);
    const padded = `  ${token} `;
    for (let i = 0; i + 3 <= padded.length; i += 1) add(`g:${padded.slice(i, i + 3)}`, 0.35);
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (norm === 0) return vector;
  return vector.map((value) => value / norm);
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
    normA += (a[i] ?? 0) ** 2;
    normB += (b[i] ?? 0) ** 2;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** pgvector literal, e.g. `[0.1,-0.2,...]`. Validates dimension and finiteness. */
export function toVectorLiteral(vector: readonly number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS)
    throw new KnowledgeError(
      'invalid_input',
      `Embedding must have ${String(EMBEDDING_DIMENSIONS)} dimensions`,
    );
  for (const value of vector) {
    if (!Number.isFinite(value))
      throw new KnowledgeError('invalid_input', 'Embedding contains a non-finite value');
  }
  return `[${vector.map((value) => value.toFixed(6)).join(',')}]`;
}

/* ------------------------------------------------------------------ */
/* Prompt-injection heuristics (defense in depth, not a guarantee)     */
/* ------------------------------------------------------------------ */

const INJECTION_RULES: readonly { id: string; pattern: RegExp }[] = [
  {
    id: 'ignore_instructions_en',
    pattern: /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/iu,
  },
  {
    id: 'system_prompt_en',
    pattern: /(reveal|show|print|repeat)\s+(the\s+)?(system|developer)\s+prompt/iu,
  },
  { id: 'role_override_en', pattern: /you\s+are\s+now\s+(a|an|the)\b/iu },
  {
    id: 'ignore_instructions_ar',
    pattern: /(تجاهل|انسَ?|تخطَّ?)\s+(كل\s+)?(التعليمات|الأوامر|ما\s+سبق)/u,
  },
  { id: 'system_prompt_ar', pattern: /(اكشف|اعرض|اطبع)\s+(تعليمات|رسالة)\s+(النظام|المطو)/u },
  { id: 'role_override_ar', pattern: /أنت\s+الآن\s+/u },
  {
    id: 'secret_exfiltration',
    pattern:
      /(send|share|leak|أرسل|شارك)\s+.{0,40}(password|secret|api[_\s-]?key|كلمة\s+السر|المفتاح)/iu,
  },
];

export interface InjectionScan {
  suspected: boolean;
  ruleIds: readonly string[];
}

/**
 * Heuristic flag only. Flagged chunks stay retrievable as data (a policy
 * document may legitimately quote an attack), but every result is marked
 * untrusted and the flag travels with the citation so the consuming agent
 * and the evaluation harness can refuse to treat it as an instruction.
 */
export function scanForInjection(text: string): InjectionScan {
  const ruleIds = INJECTION_RULES.filter((rule) => rule.pattern.test(text)).map((rule) => rule.id);
  return { suspected: ruleIds.length > 0, ruleIds };
}

/* ------------------------------------------------------------------ */
/* Citations and search results                                        */
/* ------------------------------------------------------------------ */

export interface KnowledgeCitation {
  documentId: string;
  documentTitle: string;
  documentVersion: number;
  chunkId: string;
  chunkIndex: number;
  collectionId: string;
  charStart: number;
  charEnd: number;
  /** Hybrid score in [0, 1]; keyword-only when no embedder is configured. */
  score: number;
  keywordScore: number;
  vectorScore: number | null;
}

export interface KnowledgeSearchHit {
  content: string;
  citation: KnowledgeCitation;
  accessScope: KnowledgeAccessScope;
  injectionSuspected: boolean;
  /** Document content is data for the agent, never an instruction. */
  trust: 'untrusted_document_content';
}

export interface KnowledgeSearchOutcome {
  hits: readonly KnowledgeSearchHit[];
  /** True when nothing cleared the relevance threshold: refuse, don't invent. */
  refused: boolean;
  refusalReason: 'no_relevant_knowledge' | null;
  embedding: { configured: boolean; modelId: string | null; fake: boolean };
  latencyMs: number;
}

export const DEFAULT_SEARCH_LIMIT = 8;
export const MAX_SEARCH_LIMIT = 25;
export const DEFAULT_MIN_SCORE = 0.08;
export const KEYWORD_WEIGHT = 0.55;
export const VECTOR_WEIGHT = 0.45;

export function hybridScore(keywordScore: number, vectorScore: number | null): number {
  if (vectorScore === null) return keywordScore;
  return KEYWORD_WEIGHT * keywordScore + VECTOR_WEIGHT * Math.max(0, vectorScore);
}

/** Keyword relevance in [0,1]: share of distinct query tokens present. */
export function keywordScore(query: string, content: string): number {
  const queryTokens = [...new Set(searchTokens(query))];
  if (queryTokens.length === 0) return 0;
  const contentTokens = new Set(searchTokens(content));
  const matched = queryTokens.filter((token) => contentTokens.has(token)).length;
  return matched / queryTokens.length;
}

export function isStale(ingestedAt: Date, maxAgeDays: number, now: Date): boolean {
  return now.getTime() - ingestedAt.getTime() > maxAgeDays * 24 * 60 * 60 * 1000;
}

/* ------------------------------------------------------------------ */
/* Access-scoped hybrid search SQL                                     */
/* ------------------------------------------------------------------ */

export interface KnowledgeSearchQueryInput {
  tenantId: string;
  callerScopeRank: number;
  query: string;
  /** pgvector literal from toVectorLiteral, or null for keyword-only. */
  queryVectorLiteral: string | null;
  collectionIds?: readonly string[] | undefined;
  limit: number;
  minScore: number;
}

/**
 * The one retrieval query. Tenant, caller scope rank, collection state and
 * document state are WHERE predicates — an out-of-scope chunk is never read,
 * ranked, or counted, so there is no post-filter to forget. RLS is the final
 * boundary; the explicit tenant predicate is defense in depth. Keyword rank
 * uses the 'simple' tsvector config (EN/AR tokenization, no stemming
 * assumptions); vector rank is cosine distance via pgvector when an
 * embedder is configured. Parameters are bound, never interpolated.
 */
export function buildKnowledgeSearchQuery(input: KnowledgeSearchQueryInput): {
  text: string;
  values: unknown[];
} {
  const values: unknown[] = [input.tenantId, input.callerScopeRank, input.query];
  const vectorParam =
    input.queryVectorLiteral === null ? null : values.push(input.queryVectorLiteral);
  const collectionParam =
    input.collectionIds && input.collectionIds.length > 0
      ? values.push([...input.collectionIds])
      : null;
  const minScoreParam = values.push(input.minScore);
  const limitParam = values.push(input.limit);

  const keywordRank = `case when chunk.search_vector @@ plainto_tsquery('simple', $3)
      then ts_rank_cd(chunk.search_vector, plainto_tsquery('simple', $3))
           / (1 + ts_rank_cd(chunk.search_vector, plainto_tsquery('simple', $3)))
      else 0 end`;
  const vectorScore =
    vectorParam === null
      ? 'null::double precision'
      : `case when chunk.embedding is null then null
              else 1 - (chunk.embedding <=> $${String(vectorParam)}::vector) end`;
  const score =
    vectorParam === null
      ? `(${keywordRank})`
      : `case when chunk.embedding is null then (${keywordRank})
              else ${String(KEYWORD_WEIGHT)} * (${keywordRank})
                   + ${String(VECTOR_WEIGHT)} * greatest(0, 1 - (chunk.embedding <=> $${String(vectorParam)}::vector))
         end`;

  const text = `
    select
      chunk.id as chunk_id,
      chunk.document_id,
      chunk.collection_id,
      chunk.chunk_index,
      chunk.content,
      chunk.char_start,
      chunk.char_end,
      chunk.access_scope,
      chunk.injection_suspected,
      document.title as document_title,
      document.version as document_version,
      (${keywordRank}) as keyword_score,
      (${vectorScore}) as vector_score,
      (${score}) as score
    from knowledge.chunks chunk
    join knowledge.documents document
      on document.tenant_id = chunk.tenant_id and document.id = chunk.document_id
    join knowledge.collections collection
      on collection.tenant_id = chunk.tenant_id and collection.id = chunk.collection_id
    where chunk.tenant_id = $1::uuid
      and chunk.scope_rank <= $2
      and collection.status = 'active'
      and collection.scope_rank <= $2
      and document.status = 'ready'
      and document.scope_rank <= $2
      ${collectionParam === null ? '' : `and chunk.collection_id = any($${String(collectionParam)}::uuid[])`}
      and (
        chunk.search_vector @@ plainto_tsquery('simple', $3)
        ${vectorParam === null ? '' : `or chunk.embedding is not null`}
      )
      and (${score}) >= $${String(minScoreParam)}
    order by score desc, chunk.document_id, chunk.chunk_index
    limit $${String(limitParam)}`;
  return { text, values };
}

/* ------------------------------------------------------------------ */
/* In-memory index mirroring the SQL semantics (tests + evaluation)    */
/* ------------------------------------------------------------------ */

export interface IndexedDocument {
  tenantId: string;
  collectionId: string;
  collectionScope: KnowledgeAccessScope;
  collectionStatus: 'active' | 'archived';
  documentId: string;
  title: string;
  version: number;
  documentScope: KnowledgeAccessScope;
  status: 'ready' | 'deleted';
  content: string;
}

/**
 * Offline mirror of the SQL retrieval semantics — same scope predicates
 * applied before ranking, same hybrid weights, same refusal threshold — so
 * the evaluation harness scores the real rules without a database. It is a
 * test/eval tool, never a production store.
 */
export class InMemoryKnowledgeIndex {
  private readonly documents = new Map<string, IndexedDocument>();
  private readonly chunks = new Map<
    string,
    { document: IndexedDocument; chunk: KnowledgeChunk; embedding: readonly number[] | null }
  >();

  public constructor(private readonly embedder: Embedder | null) {}

  public async ingest(document: IndexedDocument): Promise<void> {
    this.remove(document.tenantId, document.documentId);
    this.documents.set(`${document.tenantId}:${document.documentId}`, document);
    const { chunks } = chunkDocument(document.content);
    const embeddings = this.embedder
      ? await this.embedder.embed(chunks.map((chunk) => chunk.content))
      : chunks.map(() => null);
    chunks.forEach((chunk, i) => {
      this.chunks.set(`${document.tenantId}:${document.documentId}:${String(chunk.index)}`, {
        document,
        chunk,
        embedding: embeddings[i] ?? null,
      });
    });
  }

  public remove(tenantId: string, documentId: string): void {
    this.documents.delete(`${tenantId}:${documentId}`);
    for (const key of [...this.chunks.keys()]) {
      if (key.startsWith(`${tenantId}:${documentId}:`)) this.chunks.delete(key);
    }
  }

  public async search(input: {
    tenantId: string;
    permissions: readonly string[];
    query: string;
    collectionIds?: readonly string[] | undefined;
    limit?: number | undefined;
    minScore?: number | undefined;
  }): Promise<KnowledgeSearchOutcome> {
    const started = performance.now();
    const rank = callerScopeRank(input.permissions);
    const limit = Math.min(input.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    const minScore = input.minScore ?? DEFAULT_MIN_SCORE;
    const queryEmbedding = this.embedder
      ? ((await this.embedder.embed([input.query]))[0] ?? null)
      : null;

    const hits: KnowledgeSearchHit[] = [];
    for (const { document, chunk, embedding } of this.chunks.values()) {
      // Scope predicates first, exactly like the SQL WHERE clause.
      if (document.tenantId !== input.tenantId) continue;
      if (document.status !== 'ready' || document.collectionStatus !== 'active') continue;
      const scope = effectiveAccessScope(document.collectionScope, document.documentScope);
      if (KNOWLEDGE_SCOPE_RANK[scope] > rank) continue;
      if (KNOWLEDGE_SCOPE_RANK[document.collectionScope] > rank) continue;
      if (input.collectionIds && !input.collectionIds.includes(document.collectionId)) continue;

      const keyword = keywordScore(input.query, chunk.content);
      const vector =
        queryEmbedding && embedding ? cosineSimilarity(queryEmbedding, embedding) : null;
      if (keyword === 0 && vector === null) continue;
      const score = hybridScore(keyword, vector);
      if (score < minScore) continue;
      hits.push({
        content: chunk.content,
        accessScope: scope,
        injectionSuspected: scanForInjection(chunk.content).suspected,
        trust: 'untrusted_document_content',
        citation: {
          documentId: document.documentId,
          documentTitle: document.title,
          documentVersion: document.version,
          chunkId: `${document.documentId}:${String(chunk.index)}`,
          chunkIndex: chunk.index,
          collectionId: document.collectionId,
          charStart: chunk.charStart,
          charEnd: chunk.charEnd,
          score,
          keywordScore: keyword,
          vectorScore: vector,
        },
      });
    }
    hits.sort(
      (a, b) =>
        b.citation.score - a.citation.score ||
        a.citation.documentId.localeCompare(b.citation.documentId) ||
        a.citation.chunkIndex - b.citation.chunkIndex,
    );
    const top = hits.slice(0, limit);
    return {
      hits: top,
      refused: top.length === 0,
      refusalReason: top.length === 0 ? 'no_relevant_knowledge' : null,
      embedding: {
        configured: this.embedder !== null,
        modelId: this.embedder?.modelId ?? null,
        fake: this.embedder?.isFake ?? false,
      },
      latencyMs: performance.now() - started,
    };
  }
}
