import { cookies } from 'next/headers';
import { enumLabel } from '../i18n/enums';
import { formatDateTime, type Locale } from '../i18n/locale';
import { translate, translatePlural } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import { ConnectionControls } from './connection-controls';
import { DevelopmentProviderActionControls } from './development-provider-action-controls';
import { WebhookSubscriptionControls } from './webhook-subscription-controls';

export const dynamic = 'force-dynamic';

interface IntegrationConnection {
  id: string;
  connectorKey: string;
  displayName: string;
  status: string;
  capabilities: string[];
  lastValidatedAt: string | null;
  lastErrorCode: string | null;
  health: { status: string; checkedAt: string; latencyMs: number | null } | null;
}

interface SyncRun {
  state: string;
  kind: string;
  progress: { pages?: number; items?: number };
  finishedAt: string | null;
}

interface WebhookSubscription {
  id: string;
  callbackUrl: string;
  state: string;
}

interface ProviderAction {
  state: string;
  actionType: string;
  providerActionId: string | null;
  finishedAt: string | null;
}

interface ConnectionView extends IntegrationConnection {
  latestSync: SyncRun | null;
  activeWebhookCount: number;
  webhookSubscriptions: WebhookSubscription[];
  latestProviderAction: ProviderAction | null;
}

export default async function IntegrationsPage() {
  const { locale, t } = await getTranslations();
  const result = await loadConnections(locale);
  return (
    <main className="customers-page">
      <header className="customer-profile-header">
        <div>
          <p className="eyebrow">{t('integrations.eyebrow')}</p>
          <h1>{t('integrations.title')}</h1>
          <p>{t('integrations.intro')}</p>
        </div>
      </header>
      <section className="state-panel customer-state" aria-labelledby="integration-preview-heading">
        <h2 id="integration-preview-heading">{t('integrations.previewTitle')}</h2>
        <p>{t('integrations.previewNote')}</p>
      </section>
      {result.kind === 'success' ? (
        result.items.length ? (
          <section
            className="customer-card customer-card-wide"
            aria-label={t('integrations.connectionsLabel')}
          >
            <ul className="detail-list">
              {result.items.map((connection) => (
                <li key={connection.id}>
                  <strong>{connection.displayName}</strong>
                  <span>
                    <code>{connection.connectorKey}</code> ·{' '}
                    {enumLabel(locale, 'connectionStatus', connection.status)}
                    {connection.health
                      ? ` · ${t('integrations.health', {
                          status: enumLabel(locale, 'health', connection.health.status),
                        })}`
                      : ''}
                    {connection.latestSync
                      ? ` · ${t('integrations.syncState', {
                          kind: enumLabel(locale, 'syncKind', connection.latestSync.kind),
                          state: enumLabel(locale, 'syncState', connection.latestSync.state),
                        })}`
                      : ` · ${t('integrations.noSync')}`}
                  </span>
                  <small>
                    {connection.lastValidatedAt
                      ? t('integrations.validated', {
                          date: formatDateTime(locale, connection.lastValidatedAt),
                        })
                      : t('integrations.notValidated')}
                    {connection.health?.latencyMs === null || connection.health === null
                      ? ''
                      : ` · ${t('integrations.latency', { value: connection.health.latencyMs })}`}
                    {connection.lastErrorCode ? ` · ${connection.lastErrorCode}` : ''}
                    {connection.latestSync
                      ? ` · ${translatePlural(
                          locale,
                          'integrations.items',
                          connection.latestSync.progress.items ?? 0,
                        )}`
                      : ''}
                    {connection.activeWebhookCount
                      ? ` · ${translatePlural(
                          locale,
                          'integrations.activeWebhooks',
                          connection.activeWebhookCount,
                        )}`
                      : ''}
                    {connection.latestProviderAction
                      ? ` · ${t('integrations.latestAction', {
                          action: connection.latestProviderAction.actionType,
                          state: enumLabel(
                            locale,
                            'providerActionState',
                            connection.latestProviderAction.state,
                          ),
                        })}`
                      : ''}
                  </small>
                  {connection.status === 'CONNECTED' || connection.status === 'DEGRADED' ? (
                    <>
                      <ConnectionControls connectionId={connection.id} />
                      <WebhookSubscriptionControls
                        connectionId={connection.id}
                        subscriptions={connection.webhookSubscriptions}
                      />
                      {isDevelopmentConnector(connection.connectorKey) ? (
                        <DevelopmentProviderActionControls
                          connectionId={connection.id}
                          connectorKey={connection.connectorKey}
                        />
                      ) : null}
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <section className="state-panel customer-state">
            <h2>{t('integrations.emptyTitle')}</h2>
            <p>{t('integrations.emptyDescription')}</p>
          </section>
        )
      ) : (
        <section className="state-panel customer-state">
          <h2>{t('integrations.unavailable')}</h2>
          <p>{result.detail}</p>
        </section>
      )}
    </main>
  );
}

async function loadConnections(
  locale: Locale,
): Promise<{ kind: 'success'; items: ConnectionView[] } | { kind: 'error'; detail: string }> {
  const store = await cookies();
  const token = store.get('platform_access_token')?.value;
  const tenantId = store.get('platform_tenant_id')?.value;
  const baseUrl = process.env.API_INTERNAL_URL;
  if (!token || !tenantId || !baseUrl)
    return { kind: 'error', detail: translate(locale, 'integrations.error.signInLoad') };
  try {
    const response = await fetch(new URL('/v1/integrations/connections', baseUrl), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId },
    });
    if (!response.ok)
      return { kind: 'error', detail: translate(locale, 'integrations.error.loadFailed') };
    const connections = (await response.json()) as IntegrationConnection[];
    const items = await Promise.all(
      connections.map(async (connection): Promise<ConnectionView> => {
        const headers = { authorization: `Bearer ${token}`, 'x-tenant-id': tenantId };
        const [syncResponse, webhookResponse, actionResponse] = await Promise.all([
          fetch(
            new URL(
              `/v1/integrations/connections/${encodeURIComponent(connection.id)}/sync-runs`,
              baseUrl,
            ),
            { headers },
          ),
          fetch(
            new URL(
              `/v1/integrations/connections/${encodeURIComponent(connection.id)}/webhook-subscriptions`,
              baseUrl,
            ),
            { headers },
          ),
          fetch(
            new URL(
              `/v1/integrations/connections/${encodeURIComponent(connection.id)}/provider-actions`,
              baseUrl,
            ),
            { headers },
          ),
        ]);
        const syncRuns = syncResponse.ok ? ((await syncResponse.json()) as SyncRun[]) : [];
        const subscriptions = webhookResponse.ok
          ? ((await webhookResponse.json()) as WebhookSubscription[])
          : [];
        const actions = actionResponse.ok
          ? ((await actionResponse.json()) as ProviderAction[])
          : [];
        return {
          ...connection,
          latestSync: syncRuns[0] ?? null,
          webhookSubscriptions: subscriptions,
          activeWebhookCount: subscriptions.filter(
            (subscription) => subscription.state === 'ACTIVE',
          ).length,
          latestProviderAction: actions[0] ?? null,
        };
      }),
    );
    return { kind: 'success', items };
  } catch {
    return { kind: 'error', detail: translate(locale, 'integrations.error.unavailable') };
  }
}

function isDevelopmentConnector(
  connectorKey: string,
): connectorKey is 'development-api' | 'development-web-chat' {
  return connectorKey === 'development-api' || connectorKey === 'development-web-chat';
}
