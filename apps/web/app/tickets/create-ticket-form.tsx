'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { enumLabel } from '../i18n/enums';
import { createTicket, type TicketActionState } from './actions';

const initialState: TicketActionState = {};

export function CreateTicketForm() {
  const { locale, t } = useTranslations();
  const [state, action] = useActionState(createTicket, initialState);
  return (
    <section className="customer-card customer-card-wide" aria-labelledby="create-ticket-heading">
      <h2 id="create-ticket-heading">{t('tickets.createTitle')}</h2>
      <form action={action} className="customer-form">
        <label>
          {t('tickets.titleField')}
          <input maxLength={500} name="title" required />
        </label>
        <label>
          {t('common.priority')}
          <select defaultValue="NORMAL" name="priority">
            <option value="LOW">{enumLabel(locale, 'priority', 'LOW')}</option>
            <option value="NORMAL">{enumLabel(locale, 'priority', 'NORMAL')}</option>
            <option value="HIGH">{enumLabel(locale, 'priority', 'HIGH')}</option>
            <option value="URGENT">{enumLabel(locale, 'priority', 'URGENT')}</option>
          </select>
        </label>
        <label>
          {t('tickets.customerIdOptional')}
          <input name="customerId" />
        </label>
        <label>
          {t('tickets.conversationIdOptional')}
          <input name="conversationId" />
        </label>
        <p className="muted">{t('tickets.linksNote')}</p>
        <button className="action" type="submit">
          {t('tickets.createTitle')}
        </button>
        {state.error ? (
          <p className="form-error" role="alert">
            {state.error}
          </p>
        ) : null}
        {state.completed ? (
          <p className="merge-success" role="status">
            {t('tickets.created')}
          </p>
        ) : null}
      </form>
    </section>
  );
}
