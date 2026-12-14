'use client';

import { useActionState } from 'react';
import {
  requestWebhookSubscription,
  requestWebhookUnsubscription,
  type IntegrationActionState,
} from './actions';
import { useTranslations } from '../i18n/client';

interface Subscription {
  id: string;
  callbackUrl: string;
  state: string;
}

const initialState: IntegrationActionState = {};

export function WebhookSubscriptionControls({
  connectionId,
  subscriptions,
}: {
  connectionId: string;
  subscriptions: readonly Subscription[];
}) {
  const { t } = useTranslations();
  const [subscribeState, subscribeAction] = useActionState(
    requestWebhookSubscription,
    initialState,
  );
  const [unsubscribeState, unsubscribeAction] = useActionState(
    requestWebhookUnsubscription,
    initialState,
  );
  const active = subscriptions.filter((subscription) => subscription.state === 'ACTIVE');
  return (
    <section className="customer-form" aria-label={t('integrations.webhooksLabel')}>
      <h2>{t('integrations.webhookTitle')}</h2>
      <p className="muted">{t('integrations.webhookNote')}</p>
      <form action={subscribeAction} className="approval-actions">
        <input type="hidden" name="connectionId" value={connectionId} />
        <label>
          {t('integrations.callbackUrl')}
          <input name="callbackUrl" type="url" inputMode="url" required />
        </label>
        <button type="submit">{t('integrations.requestWebhook')}</button>
      </form>
      {active.length ? (
        <ul className="detail-list">
          {active.map((subscription) => (
            <li key={subscription.id}>
              <span>
                <bdi>{subscription.callbackUrl}</bdi>
              </span>
              <form action={unsubscribeAction}>
                <input type="hidden" name="connectionId" value={connectionId} />
                <input type="hidden" name="subscriptionId" value={subscription.id} />
                <button type="submit">{t('integrations.requestRemoval')}</button>
              </form>
            </li>
          ))}
        </ul>
      ) : null}
      {subscribeState.error || unsubscribeState.error ? (
        <p className="form-error" role="alert">
          {subscribeState.error ?? unsubscribeState.error}
        </p>
      ) : null}
      {subscribeState.completed || unsubscribeState.completed ? (
        <p className="merge-success" role="status">
          {subscribeState.completed ?? unsubscribeState.completed}
        </p>
      ) : null}
    </section>
  );
}
