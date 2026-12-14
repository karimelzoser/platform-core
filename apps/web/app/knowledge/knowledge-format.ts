/* Plain-word labels for the knowledge workspace, in the active locale. */

import { enumLabel } from '../i18n/enums';
import type { Locale } from '../i18n/locale';
import { translate, translatePlural } from '../i18n/messages';

export type KnowledgeScope = 'members' | 'managers' | 'admins';

export function scopeLabel(locale: Locale, scope: string): string {
  return enumLabel(locale, 'knowledgeScope', scope);
}

export interface CitationLike {
  documentTitle: string;
  documentVersion: number;
  chunkIndex: number;
  score: number;
}

/** One-line source label shown under every search result. */
export function citationLabel(locale: Locale, citation: CitationLike): string {
  return translate(locale, 'knowledge.citation', {
    title: citation.documentTitle,
    version: citation.documentVersion,
    part: citation.chunkIndex + 1,
    match: Math.round(citation.score * 100),
  });
}

export function freshnessLabel(locale: Locale, ingestedAt: string, now: Date = new Date()): string {
  const ingested = new Date(ingestedAt).getTime();
  if (Number.isNaN(ingested)) return translate(locale, 'knowledge.freshness.recent');
  const days = Math.floor((now.getTime() - ingested) / (24 * 60 * 60 * 1000));
  if (days <= 0) return translate(locale, 'knowledge.freshness.today');
  if (days === 1) return translate(locale, 'knowledge.freshness.yesterday');
  if (days < 30) return translatePlural(locale, 'knowledge.freshness.daysAgo', days);
  return translatePlural(locale, 'knowledge.freshness.monthsAgo', Math.floor(days / 30));
}

export function embeddingLabel(
  locale: Locale,
  embedding: { configured: boolean; modelId: string | null; fake: boolean },
): string {
  if (!embedding.configured) return translate(locale, 'knowledge.embedding.keywordOnly');
  if (embedding.fake) return translate(locale, 'knowledge.embedding.fake');
  return embedding.modelId
    ? translate(locale, 'knowledge.embedding.configured', { model: embedding.modelId })
    : translate(locale, 'knowledge.embedding.configuredPlain');
}
