import type { Metadata } from 'next';
import { platformRequest } from '../campaigns/platform-api';
import { formatNumber } from '../i18n/locale';
import { translatePlural, type MessageKey } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import {
  EmptyState,
  MetricCard,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import { addKnowledgeDocument, createKnowledgeCollection } from './actions';
import { citationLabel, embeddingLabel, freshnessLabel, scopeLabel } from './knowledge-format';

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  collection_created: 'knowledge.message.collectionCreated',
  document_added: 'knowledge.message.documentAdded',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('knowledge.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Collection {
  id: string;
  name: string;
  accessScope: string;
  status: string;
  documentCount: number;
}

interface KnowledgeDocument {
  id: string;
  collectionId: string;
  title: string;
  language: string;
  effectiveScope: string;
  version: number;
  chunkCount: number;
  ingestedAt: string;
}

interface SearchOutcome {
  hits: readonly {
    content: string;
    injectionSuspected: boolean;
    citation: {
      documentId: string;
      documentTitle: string;
      documentVersion: number;
      chunkId: string;
      chunkIndex: number;
      score: number;
    };
  }[];
  refused: boolean;
  embedding: { configured: boolean; modelId: string | null; fake: boolean };
}

interface PageProps {
  searchParams: Promise<{ message?: string; q?: string }>;
}

const SCOPES = ['members', 'managers', 'admins'] as const;

export default async function KnowledgePage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message, q } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const [collectionsResult, documentsResult] = await Promise.all([
    platformRequest<{ collections: readonly Collection[] }>('/v1/knowledge/collections'),
    platformRequest<{ documents: readonly KnowledgeDocument[] }>('/v1/knowledge/documents'),
  ]);
  if (collectionsResult.kind !== 'success' || documentsResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('knowledge.unavailableTitle')}
          description={t('knowledge.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const collections = collectionsResult.data.collections;
  const documents = documentsResult.data.documents;
  const collectionName = new Map(collections.map((collection) => [collection.id, collection.name]));

  const query = q?.trim() ?? '';
  const searchResult = query
    ? await platformRequest<SearchOutcome>('/v1/knowledge/search', {
        method: 'POST',
        body: { query, limit: 8 },
      })
    : null;

  return (
    <PageShell aria-labelledby="knowledge-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('knowledge.eyebrow')}
          title={<span id="knowledge-title">{t('knowledge.title')}</span>}
          description={t('knowledge.description')}
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <div className="ds-metric-grid">
          <MetricCard
            label={t('knowledge.collections')}
            value={formatNumber(locale, collections.length)}
          />
          <MetricCard
            label={t('knowledge.documents')}
            value={formatNumber(locale, documents.length)}
          />
          <MetricCard
            label={t('knowledge.searchableParts')}
            value={formatNumber(
              locale,
              documents.reduce((sum, document) => sum + document.chunkCount, 0),
            )}
          />
        </div>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('knowledge.searchEyebrow')}</p>
                <h2>{t('knowledge.askTitle')}</h2>
              </div>
              {searchResult?.kind === 'success' ? (
                <StatusBadge tone="info">
                  {embeddingLabel(locale, searchResult.data.embedding)}
                </StatusBadge>
              ) : null}
            </div>
            <form action="/knowledge" method="get" className="identity-form">
              <div className="identity-field">
                <label htmlFor="knowledge-query">{t('knowledge.questionLabel')}</label>
                <input
                  id="knowledge-query"
                  name="q"
                  defaultValue={query}
                  placeholder={t('knowledge.questionPlaceholder')}
                  required
                />
              </div>
              <button className="ds-button ds-button--primary" type="submit">
                {t('common.search')}
              </button>
            </form>
            {searchResult?.kind === 'success' ? (
              searchResult.data.refused ? (
                <EmptyState
                  title={t('knowledge.noAnswerTitle')}
                  description={t('knowledge.noAnswerDescription')}
                />
              ) : (
                <Stack gap="compact">
                  {searchResult.data.hits.map((hit) => (
                    <article key={hit.citation.chunkId} className="identity-notice">
                      {/* Document text from the API, shown as returned. */}
                      <p>{hit.content}</p>
                      <p className="identity-muted">
                        {t('knowledge.source', { citation: citationLabel(locale, hit.citation) })}
                        {hit.injectionSuspected ? ` · ${t('knowledge.injectionWarning')}` : ''}
                      </p>
                    </article>
                  ))}
                </Stack>
              )
            ) : searchResult ? (
              <EmptyState
                title={t('knowledge.searchUnavailableTitle')}
                description={t('knowledge.searchUnavailableDescription')}
              />
            ) : null}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('knowledge.documentsEyebrow')}</p>
                <h2>{t('knowledge.addDocumentTitle')}</h2>
              </div>
              <StatusBadge tone="neutral">{t('knowledge.pasteText')}</StatusBadge>
            </div>
            {collections.length ? (
              <form action={addKnowledgeDocument} className="identity-form">
                <div className="identity-form-grid">
                  <div className="identity-field">
                    <label htmlFor="knowledge-document-collection">
                      {t('knowledge.collection')}
                    </label>
                    <select id="knowledge-document-collection" name="collectionId" required>
                      {collections.map((collection) => (
                        <option key={collection.id} value={collection.id}>
                          {collection.name} ({scopeLabel(locale, collection.accessScope)})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor="knowledge-document-title">{t('knowledge.documentTitle')}</label>
                    <input id="knowledge-document-title" name="title" required maxLength={300} />
                  </div>
                  <div className="identity-field">
                    <label htmlFor="knowledge-document-scope">{t('knowledge.whoCanSee')}</label>
                    <select id="knowledge-document-scope" name="accessScope" defaultValue="members">
                      {SCOPES.map((value) => (
                        <option key={value} value={value}>
                          {scopeLabel(locale, value)}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="identity-field">
                    <label htmlFor="knowledge-document-language">{t('common.language')}</label>
                    <select id="knowledge-document-language" name="language" defaultValue="unknown">
                      <option value="unknown">{t('knowledge.languageNotSure')}</option>
                      <option value="en">{t('knowledge.languageEnglish')}</option>
                      <option value="ar">{t('knowledge.languageArabic')}</option>
                      <option value="mixed">{t('knowledge.languageMixed')}</option>
                    </select>
                  </div>
                </div>
                <div className="identity-field">
                  <label htmlFor="knowledge-document-content">{t('knowledge.text')}</label>
                  <textarea id="knowledge-document-content" name="content" rows={8} required />
                </div>
                <button className="ds-button ds-button--primary" type="submit">
                  {t('knowledge.addDocument')}
                </button>
              </form>
            ) : (
              <EmptyState
                title={t('knowledge.noCollectionTitle')}
                description={t('knowledge.noCollectionDescription')}
              />
            )}
            {documents.length ? (
              <Stack gap="compact">
                {documents.map((document) => (
                  <div key={document.id} className="identity-notice">
                    <strong>
                      <bdi>{document.title}</bdi>
                    </strong>{' '}
                    <span className="identity-muted">
                      {t('knowledge.documentMeta', {
                        collection:
                          collectionName.get(document.collectionId) ??
                          t('knowledge.collectionFallback'),
                        scope: scopeLabel(locale, document.effectiveScope),
                        version: document.version,
                        parts: translatePlural(locale, 'knowledge.parts', document.chunkCount),
                        freshness: freshnessLabel(locale, document.ingestedAt),
                      })}
                    </span>
                  </div>
                ))}
              </Stack>
            ) : (
              <EmptyState
                title={t('knowledge.noDocumentsTitle')}
                description={t('knowledge.noDocumentsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('knowledge.collectionsEyebrow')}</p>
                <h2>{t('knowledge.newCollection')}</h2>
              </div>
              <StatusBadge tone="warning">{t('knowledge.needsApproval')}</StatusBadge>
            </div>
            <p className="identity-muted">{t('knowledge.collectionHelp')}</p>
            <form action={createKnowledgeCollection} className="identity-form">
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="knowledge-collection-name">{t('knowledge.name')}</label>
                  <input id="knowledge-collection-name" name="name" required maxLength={160} />
                </div>
                <div className="identity-field">
                  <label htmlFor="knowledge-collection-scope">{t('knowledge.whoCanSee')}</label>
                  <select id="knowledge-collection-scope" name="accessScope" defaultValue="members">
                    {SCOPES.map((value) => (
                      <option key={value} value={value}>
                        {scopeLabel(locale, value)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <button className="ds-button ds-button--secondary" type="submit">
                {t('knowledge.createCollection')}
              </button>
            </form>
            {collections.length ? (
              <div className="identity-role-list" aria-label={t('knowledge.collectionsLabel')}>
                {collections.map((collection) => (
                  <StatusBadge key={collection.id} tone="neutral">
                    <bdi>{collection.name}</bdi> · {scopeLabel(locale, collection.accessScope)} ·{' '}
                    {translatePlural(locale, 'knowledge.documentsCount', collection.documentCount)}
                  </StatusBadge>
                ))}
              </div>
            ) : null}
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}
