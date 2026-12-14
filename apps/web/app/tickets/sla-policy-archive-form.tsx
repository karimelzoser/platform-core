'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { requestSlaPolicyArchive, type TicketActionState } from './actions';

const initialState: TicketActionState = {};

export function SlaPolicyArchiveForm({ slaPolicyId }: { slaPolicyId: string }) {
  const { t } = useTranslations();
  const [state, action] = useActionState(requestSlaPolicyArchive, initialState);
  return (
    <form action={action} className="approval-actions">
      <input name="slaPolicyId" type="hidden" value={slaPolicyId} readOnly />
      <button type="submit">{t('tickets.requestArchive')}</button>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.completed ? (
        <p className="merge-success" role="status">
          {t('tickets.archiveRecorded')}
        </p>
      ) : null}
    </form>
  );
}
