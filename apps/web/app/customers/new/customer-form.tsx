'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useTranslations } from '../../i18n/client';
import { createCustomer, type CustomerCreationState } from './actions';

const initialState: CustomerCreationState = {};

export function CustomerForm() {
  const { t } = useTranslations();
  const [state, formAction] = useActionState(createCustomer, initialState);
  const [submissionId, setSubmissionId] = useState('');

  useEffect(() => {
    setSubmissionId(crypto.randomUUID());
  }, []);

  return (
    <form action={formAction} className="customer-form">
      <input name="submissionId" type="hidden" value={submissionId} readOnly />
      <div className="customer-form-grid">
        <label>
          {t('customerNew.displayName')}
          <input name="displayName" autoComplete="name" maxLength={300} />
        </label>
        <label>
          {t('customerNew.company')}
          <input name="companyName" autoComplete="organization" maxLength={300} />
        </label>
        <label>
          {t('customerNew.firstName')}
          <input name="firstName" autoComplete="given-name" maxLength={150} />
        </label>
        <label>
          {t('customerNew.lastName')}
          <input name="lastName" autoComplete="family-name" maxLength={150} />
        </label>
        <label>
          {t('customerNew.email')}
          <input name="email" autoComplete="email" inputMode="email" type="email" maxLength={320} />
        </label>
        <label>
          {t('customerNew.phone')}
          <input
            name="phone"
            autoComplete="tel"
            inputMode="tel"
            placeholder="+201234567890"
            maxLength={32}
          />
        </label>
        <label>
          {t('customerNew.preferredLanguage')}
          <select name="preferredLanguage" defaultValue="">
            <option value="">{t('customerDetail.notSet')}</option>
            <option value="en">English</option>
            <option value="ar">العربية</option>
          </select>
        </label>
        <label>
          {t('customerNew.timezone')}
          <input name="timezone" autoComplete="off" placeholder="Africa/Cairo" maxLength={100} />
        </label>
      </div>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      <CustomerSubmit disabled={!submissionId} />
    </form>
  );
}

function CustomerSubmit({ disabled }: { disabled: boolean }) {
  const { t } = useTranslations();
  const { pending } = useFormStatus();
  return (
    <button className="action" type="submit" disabled={disabled || pending}>
      {pending ? t('customerNew.creating') : t('customers.create')}
    </button>
  );
}
