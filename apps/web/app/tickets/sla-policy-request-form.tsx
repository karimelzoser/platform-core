'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { enumLabel } from '../i18n/enums';
import { requestSlaPolicy, type TicketActionState } from './actions';

const initialState: TicketActionState = {};

export function SlaPolicyRequestForm() {
  const { locale, t } = useTranslations();
  const [state, action] = useActionState(requestSlaPolicy, initialState);
  return (
    <section className="customer-card" aria-labelledby="sla-policy-heading">
      <h2 id="sla-policy-heading">{t('tickets.requestPolicyTitle')}</h2>
      <p className="muted">{t('tickets.requestPolicyDescription')}</p>
      <form action={action} className="customer-form">
        <label>
          {t('tickets.policyName')}
          <input name="name" maxLength={120} required />
        </label>
        <label>
          {t('common.priority')}
          <select name="priority" defaultValue="NORMAL">
            <option value="LOW">{enumLabel(locale, 'priority', 'LOW')}</option>
            <option value="NORMAL">{enumLabel(locale, 'priority', 'NORMAL')}</option>
            <option value="HIGH">{enumLabel(locale, 'priority', 'HIGH')}</option>
            <option value="URGENT">{enumLabel(locale, 'priority', 'URGENT')}</option>
          </select>
        </label>
        <label>
          {t('tickets.firstResponseMinutes')}
          <input
            name="firstResponseMinutes"
            type="number"
            min="1"
            max="10080"
            defaultValue="60"
            required
          />
        </label>
        <label>
          {t('tickets.resolutionMinutes')}
          <input
            name="resolutionMinutes"
            type="number"
            min="1"
            max="43200"
            defaultValue="480"
            required
          />
        </label>
        <label>
          {t('tickets.escalationMinutes')}
          <input name="escalationMinutes" type="number" min="1" max="43200" />
        </label>
        <button className="action" type="submit">
          {t('tickets.requestApproval')}
        </button>
        {state.error ? (
          <p className="form-error" role="alert">
            {state.error}
          </p>
        ) : null}
        {state.completed ? (
          <p className="merge-success" role="status">
            {t('tickets.approvalRecorded')}
          </p>
        ) : null}
      </form>
    </section>
  );
}
