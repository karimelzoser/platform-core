'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { enumLabel } from '../../i18n/enums';
import { useTranslations } from '../../i18n/client';
import { suppressCustomerChannel, type SuppressionState } from './suppression-actions';

const initialState: SuppressionState = {};

export function SuppressionForm({ customerId }: { customerId: string }) {
  const { locale, t } = useTranslations();
  const [state, action] = useActionState(suppressCustomerChannel, initialState);
  const [submissionId, setSubmissionId] = useState('');

  useEffect(() => {
    setSubmissionId(crypto.randomUUID());
  }, []);

  return (
    <form action={action} className="customer-form">
      <input type="hidden" name="customerId" value={customerId} />
      <input type="hidden" name="submissionId" value={submissionId} readOnly />
      <label>
        {t('customerDetail.channel')}
        <select name="channel" defaultValue="" required>
          <option disabled value="">
            {t('customerDetail.selectChannel')}
          </option>
          {['EMAIL', 'SMS', 'WHATSAPP', 'MESSENGER', 'INSTAGRAM', 'PUSH'].map((channel) => (
            <option key={channel} value={channel}>
              {enumLabel(locale, 'channel', channel)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('customerDetail.optOutReason')}
        <textarea name="reason" minLength={3} maxLength={500} required />
      </label>
      <Submit disabled={!submissionId} />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.suppressed ? (
        <p className="merge-success" role="status">
          {t('customerDetail.optOutRecorded')}
        </p>
      ) : null}
    </form>
  );
}

function Submit({ disabled }: { disabled: boolean }) {
  const { t } = useTranslations();
  const { pending } = useFormStatus();
  return (
    <button className="action" type="submit" disabled={disabled || pending}>
      {pending ? t('customerDetail.recording') : t('customerDetail.recordOptOut')}
    </button>
  );
}
