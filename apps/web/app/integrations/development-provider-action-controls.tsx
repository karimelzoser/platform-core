'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { requestDevelopmentProviderAction, type IntegrationActionState } from './actions';

const initialState: IntegrationActionState = {};

/** Visible only for seeded disposable connectors; real provider controls remain unavailable. */
export function DevelopmentProviderActionControls({
  connectionId,
  connectorKey,
}: {
  connectionId: string;
  connectorKey: 'development-api' | 'development-web-chat';
}) {
  const { t } = useTranslations();
  const [state, action] = useActionState(requestDevelopmentProviderAction, initialState);
  return (
    <section className="customer-form" aria-label={t('integrations.devActionLabel')}>
      <h2>{t('integrations.devActionTitle')}</h2>
      <p className="muted">{t('integrations.devActionNote')}</p>
      <form action={action} className="approval-actions">
        <input type="hidden" name="connectionId" value={connectionId} />
        <input type="hidden" name="connectorKey" value={connectorKey} />
        <button type="submit">{t('integrations.requestDevEcho')}</button>
      </form>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.completed ? (
        <p className="merge-success" role="status">
          {state.completed}
        </p>
      ) : null}
    </section>
  );
}
