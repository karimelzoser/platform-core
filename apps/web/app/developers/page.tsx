import type { Metadata } from 'next';
import Link from 'next/link';
import { ApprovalActionForm } from '../approval-action-form';
import { platformRequest } from '../campaigns/platform-api';
import {
  EmptyState,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import {
  createApiKey,
  createWebhook,
  revokeApiKey,
  rotateWebhookSecret,
  setWebhookStatus,
  testWebhook,
} from './actions';
import { formatNumber } from '../i18n/locale';
import { getTranslations } from '../i18n/server';
import {
  deliveryStatusLabel,
  deliveryStatusTone,
  formatDateTime,
  formatLatency,
  keyStateLabel,
  keyStateTone,
  subscriptionStatusLabel,
} from './developer-format';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('developers.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface Catalog {
  permissions: readonly {
    code: string;
    category: string;
    description: string;
    grantableToApiKey: boolean;
  }[];
  webhookEventTypes: readonly string[];
  endpoints: readonly {
    method: string;
    path: string;
    permission: string;
    risk: string;
    summaryEn: string;
    summaryAr: string;
  }[];
  apiKeyRateLimitPerMinute: number;
  webhookSignatureHeader: string;
  coverage: string;
}

interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: readonly string[];
  state: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

interface Subscription {
  id: string;
  name: string;
  url: string;
  eventTypes: readonly string[];
  status: string;
  secretFingerprint: string;
  consecutiveFailures: number;
  disabledReason: string | null;
  createdAt: string;
}

interface Delivery {
  id: string;
  eventType: string;
  status: string;
  attempts: number;
  nextAttemptAt: string;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

interface PageProps {
  searchParams: Promise<{ subscriptionId?: string }>;
}

export default async function DevelopersPage({ searchParams }: PageProps) {
  const { subscriptionId } = await searchParams;
  const { locale, t } = await getTranslations();
  const catalogResult = await platformRequest<Catalog>('/v1/developer/catalog');
  if (catalogResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('developers.unavailableTitle')}
          description={t('developers.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const catalog = catalogResult.data;
  const grantable = catalog.permissions.filter((permission) => permission.grantableToApiKey);

  const keysResult = await platformRequest<{ items: readonly ApiKey[] }>('/v1/developer/api-keys');
  const keys = keysResult.kind === 'success' ? keysResult.data.items : [];
  const webhooksResult = await platformRequest<{ items: readonly Subscription[] }>(
    '/v1/developer/webhooks',
  );
  const subscriptions = webhooksResult.kind === 'success' ? webhooksResult.data.items : [];
  const selected =
    subscriptions.find((subscription) => subscription.id === subscriptionId) ?? subscriptions[0];
  const deliveriesResult = selected
    ? await platformRequest<{ items: readonly Delivery[]; total: number }>(
        `/v1/developer/webhooks/${encodeURIComponent(selected.id)}/deliveries?limit=50`,
      )
    : null;
  const deliveries = deliveriesResult?.kind === 'success' ? deliveriesResult.data.items : [];

  return (
    <PageShell aria-labelledby="developers-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('developers.eyebrow')}
          title={<span id="developers-title">{t('developers.heading')}</span>}
          description={t('developers.description')}
        />
        <p className="identity-muted">
          {t('developers.rateAndSignature', {
            count: catalog.apiKeyRateLimitPerMinute,
            header: catalog.webhookSignatureHeader,
          })}{' '}
          {/* Coverage text is API data, shown as returned. */}
          {catalog.coverage}
        </p>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('developers.apiKeysEyebrow')}</p>
                <h2>{t('developers.yourKeys')}</h2>
              </div>
              <StatusBadge tone="warning">{t('developers.createNeedsApproval')}</StatusBadge>
            </div>
            {keys.length === 0 ? (
              <p className="identity-muted">{t('developers.noKeys')}</p>
            ) : (
              <div className="identity-table-wrap">
                <table className="identity-table" aria-label={t('developers.keysLabel')}>
                  <thead>
                    <tr>
                      <th scope="col">{t('developers.name')}</th>
                      <th scope="col">{t('developers.key')}</th>
                      <th scope="col">{t('developers.permissions')}</th>
                      <th scope="col">{t('developers.state')}</th>
                      <th scope="col">{t('developers.lastUsed')}</th>
                      <th scope="col">{t('common.expires')}</th>
                      <th scope="col">{t('developers.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {keys.map((key) => (
                      <tr key={key.id}>
                        <td>{key.name}</td>
                        <td>
                          <code>{key.prefix}…</code>
                        </td>
                        <td>{key.scopes.join(', ')}</td>
                        <td>
                          <StatusBadge tone={keyStateTone(key.state)}>
                            {keyStateLabel(locale, key.state)}
                          </StatusBadge>
                        </td>
                        <td>{formatDateTime(locale, key.lastUsedAt)}</td>
                        <td>{formatDateTime(locale, key.expiresAt)}</td>
                        <td>
                          {key.state === 'active' ? (
                            <ApprovalActionForm
                              action={revokeApiKey}
                              approvalAction="developer.api_key.revoke"
                              resourceId={key.id}
                              submitLabel={t('developers.revoke')}
                              finishLabel={t('developers.revokeNow')}
                              submitClassName="ds-button ds-button--danger"
                            >
                              <input type="hidden" name="keyId" value={key.id} />
                            </ApprovalActionForm>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <ApprovalActionForm
              action={createApiKey}
              approvalAction="developer.api_key.create"
              resourceId="new-api-key"
              submitLabel={t('developers.createKey')}
              finishLabel={t('developers.createKeyNow')}
            >
              <div className="identity-form-grid">
                <label>
                  {t('developers.name')}
                  <input
                    name="name"
                    required
                    maxLength={120}
                    placeholder={t('developers.keyNamePlaceholder')}
                  />
                </label>
                <label>
                  {t('developers.expiresOptional')}
                  <input name="expiresAt" type="date" />
                </label>
              </div>
              <fieldset>
                <legend>{t('developers.keyPermissions')}</legend>
                <p className="identity-muted">{t('developers.keyPermissionsNote')}</p>
                {grantable.map((permission) => (
                  <label key={permission.code} className="identity-checkbox-row">
                    <input type="checkbox" name="scopes" value={permission.code} />{' '}
                    <code>{permission.code}</code> — {/* Description is API data. */}
                    {permission.description}
                  </label>
                ))}
              </fieldset>
            </ApprovalActionForm>
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('developers.webhooksEyebrow')}</p>
                <h2>{t('developers.webhooksTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('developers.createNeedsApproval')}</StatusBadge>
            </div>
            {subscriptions.length === 0 ? (
              <p className="identity-muted">{t('developers.noWebhooks')}</p>
            ) : (
              <div className="identity-table-wrap">
                <table className="identity-table" aria-label={t('developers.subscriptionsLabel')}>
                  <thead>
                    <tr>
                      <th scope="col">{t('developers.name')}</th>
                      <th scope="col">{t('developers.url')}</th>
                      <th scope="col">{t('developers.events')}</th>
                      <th scope="col">{t('developers.state')}</th>
                      <th scope="col">{t('developers.secret')}</th>
                      <th scope="col">{t('developers.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {subscriptions.map((subscription) => (
                      <tr key={subscription.id}>
                        <td>
                          <Link href={`/developers?subscriptionId=${subscription.id}`}>
                            {subscription.name}
                          </Link>
                          {subscription.disabledReason ? (
                            <p className="identity-muted">{subscription.disabledReason}</p>
                          ) : null}
                        </td>
                        <td>
                          <code>{subscription.url}</code>
                        </td>
                        <td>{subscription.eventTypes.join(', ')}</td>
                        <td>
                          <StatusBadge
                            tone={subscription.status === 'active' ? 'success' : 'danger'}
                          >
                            {subscriptionStatusLabel(locale, subscription.status)}
                          </StatusBadge>
                        </td>
                        <td>
                          <code>…{subscription.secretFingerprint}</code>
                        </td>
                        <td>
                          <div className="identity-actions-row">
                            {subscription.status === 'active' ? (
                              <>
                                <ApprovalActionForm
                                  action={testWebhook}
                                  approvalAction="developer.webhook.test"
                                  resourceId={subscription.id}
                                  submitLabel={t('developers.sendTest')}
                                  submitClassName="ds-button ds-button--secondary"
                                >
                                  <input
                                    type="hidden"
                                    name="subscriptionId"
                                    value={subscription.id}
                                  />
                                </ApprovalActionForm>
                                <ApprovalActionForm
                                  action={setWebhookStatus}
                                  approvalAction="developer.webhook.disable"
                                  resourceId={subscription.id}
                                  submitLabel={t('developers.disable')}
                                  submitClassName="ds-button ds-button--danger"
                                >
                                  <input
                                    type="hidden"
                                    name="subscriptionId"
                                    value={subscription.id}
                                  />
                                  <input type="hidden" name="status" value="disabled" />
                                </ApprovalActionForm>
                              </>
                            ) : (
                              <ApprovalActionForm
                                action={setWebhookStatus}
                                approvalAction="developer.webhook.enable"
                                resourceId={subscription.id}
                                submitLabel={t('developers.enable')}
                              >
                                <input
                                  type="hidden"
                                  name="subscriptionId"
                                  value={subscription.id}
                                />
                                <input type="hidden" name="status" value="active" />
                              </ApprovalActionForm>
                            )}
                            <ApprovalActionForm
                              action={rotateWebhookSecret}
                              approvalAction="developer.webhook.rotate_secret"
                              resourceId={subscription.id}
                              submitLabel={t('developers.rotateSecret')}
                              finishLabel={t('developers.rotateNow')}
                              submitClassName="ds-button ds-button--secondary"
                            >
                              <input type="hidden" name="subscriptionId" value={subscription.id} />
                            </ApprovalActionForm>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <ApprovalActionForm
              action={createWebhook}
              approvalAction="developer.webhook.create"
              resourceId="new-webhook"
              submitLabel={t('developers.createWebhook')}
              finishLabel={t('developers.createWebhookNow')}
            >
              <div className="identity-form-grid">
                <label>
                  {t('developers.name')}
                  <input
                    name="name"
                    required
                    maxLength={120}
                    placeholder={t('developers.webhookNamePlaceholder')}
                  />
                </label>
                <label>
                  {t('developers.httpsUrl')}
                  <input
                    name="url"
                    required
                    type="url"
                    placeholder="https://hooks.example.com/inbound"
                  />
                </label>
              </div>
              <fieldset>
                <legend>{t('developers.eventsToSend')}</legend>
                {catalog.webhookEventTypes.map((eventType) => (
                  <label key={eventType} className="identity-checkbox-row">
                    <input type="checkbox" name="eventTypes" value={eventType} />{' '}
                    <code>{eventType}</code>
                  </label>
                ))}
              </fieldset>
            </ApprovalActionForm>
          </Stack>
        </SurfaceCard>

        {selected ? (
          <SurfaceCard>
            <Stack>
              <div className="identity-section-heading">
                <div>
                  <p className="ds-eyebrow">{t('developers.deliveryEyebrow')}</p>
                  <h2>{t('developers.deliveriesFor', { name: selected.name })}</h2>
                </div>
              </div>
              {deliveries.length === 0 ? (
                <p className="identity-muted">{t('developers.noDeliveries')}</p>
              ) : (
                <div className="identity-table-wrap">
                  <table className="identity-table" aria-label={t('developers.deliveriesLabel')}>
                    <thead>
                      <tr>
                        <th scope="col">{t('developers.event')}</th>
                        <th scope="col">{t('developers.state')}</th>
                        <th scope="col">{t('developers.attempts')}</th>
                        <th scope="col">{t('developers.receiverAnswered')}</th>
                        <th scope="col">{t('developers.timeTaken')}</th>
                        <th scope="col">{t('developers.when')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {deliveries.map((delivery) => (
                        <tr key={delivery.id}>
                          <td>
                            <code>{delivery.eventType}</code>
                            {delivery.lastError ? (
                              <p className="identity-muted">{delivery.lastError}</p>
                            ) : null}
                          </td>
                          <td>
                            <StatusBadge tone={deliveryStatusTone(delivery.status)}>
                              {deliveryStatusLabel(locale, delivery.status)}
                            </StatusBadge>
                          </td>
                          <td>{formatNumber(locale, delivery.attempts)}</td>
                          <td>{delivery.lastStatusCode ?? '—'}</td>
                          <td>{formatLatency(locale, delivery.lastLatencyMs)}</td>
                          <td>
                            {formatDateTime(locale, delivery.deliveredAt ?? delivery.createdAt)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Stack>
          </SurfaceCard>
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('developers.endpointsEyebrow')}</p>
                <h2>{t('developers.endpointsTitle')}</h2>
              </div>
            </div>
            <p className="identity-muted">{catalog.coverage}</p>
            <div className="identity-table-wrap">
              <table className="identity-table" aria-label={t('developers.endpointsLabel')}>
                <thead>
                  <tr>
                    <th scope="col">{t('developers.method')}</th>
                    <th scope="col">{t('developers.path')}</th>
                    <th scope="col">{t('developers.whatItDoes')}</th>
                    <th scope="col">{t('developers.permission')}</th>
                  </tr>
                </thead>
                <tbody>
                  {catalog.endpoints.map((endpoint) => (
                    <tr key={`${endpoint.method} ${endpoint.path}`}>
                      <td>{endpoint.method}</td>
                      <td>
                        <code>{endpoint.path}</code>
                      </td>
                      {/* Endpoint summaries ship in both languages; show the active one. */}
                      <td>{locale === 'ar' ? endpoint.summaryAr : endpoint.summaryEn}</td>
                      <td>
                        <code>{endpoint.permission}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Stack>
        </SurfaceCard>
      </Stack>
    </PageShell>
  );
}
