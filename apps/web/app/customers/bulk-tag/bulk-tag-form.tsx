'use client';

import { useActionState, useEffect, useState } from 'react';
import { useFormStatus } from 'react-dom';
import { useTranslations } from '../../i18n/client';
import { translatePlural } from '../../i18n/messages';
import { assignBulkTag, type BulkTagState } from './actions';

const initialState: BulkTagState = {};

interface Customer {
  id: string;
  name: string;
}

interface Tag {
  id: string;
  name: string;
}

export function BulkTagForm({
  customers,
  tags,
}: {
  customers: readonly Customer[];
  tags: readonly Tag[];
}) {
  const { locale, t } = useTranslations();
  const [state, action] = useActionState(assignBulkTag, initialState);
  const [submissionId, setSubmissionId] = useState('');
  useEffect(() => {
    setSubmissionId(crypto.randomUUID());
  }, []);

  if (!customers.length || !tags.length) {
    return <p className="muted">{t('bulkTag.needCustomerTag')}</p>;
  }
  return (
    <form action={action} className="customer-form">
      <input type="hidden" name="submissionId" value={submissionId} readOnly />
      <label>
        {t('customers.tag')}
        <select name="tagId" defaultValue="" required>
          <option disabled value="">
            {t('bulkTag.selectTag')}
          </option>
          {tags.map((tag) => (
            <option key={tag.id} value={tag.id}>
              {tag.name}
            </option>
          ))}
        </select>
      </label>
      <fieldset>
        <legend>{t('bulkTag.selectCustomers')}</legend>
        <ul className="detail-list">
          {customers.map((customer) => (
            <li key={customer.id}>
              <label>
                <input name="customerId" type="checkbox" value={customer.id} /> {customer.name}
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <Submit disabled={!submissionId} />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.assignedCount !== undefined ? (
        <p className="merge-success" role="status">
          {translatePlural(locale, 'bulkTag.result', state.assignedCount, {
            already: state.alreadyAssignedCount ?? 0,
          })}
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
      {pending ? t('bulkTag.assigning') : t('bulkTag.assign')}
    </button>
  );
}
