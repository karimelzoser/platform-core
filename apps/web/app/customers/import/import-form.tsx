'use client';
import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { useTranslations } from '../../i18n/client';
import { translatePlural } from '../../i18n/messages';
import { importCustomers, type ImportState } from './actions';
const initialState: ImportState = {};
export function ImportForm() {
  const { locale, t } = useTranslations();
  const [state, action] = useActionState(importCustomers, initialState);
  return (
    <form action={action} className="customer-form">
      <label>
        {t('customerImport.csvFile')}
        <input name="file" type="file" accept=".csv,text/csv" required />
      </label>
      <p className="muted">{t('customerImport.headerNote')}</p>
      <Submit />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.count ? (
        <p className="merge-success" role="status">
          {translatePlural(locale, 'customerImport.imported', state.count)}
        </p>
      ) : null}
    </form>
  );
}
function Submit() {
  const { t } = useTranslations();
  const { pending } = useFormStatus();
  return (
    <button className="action" type="submit" disabled={pending}>
      {pending ? t('customerImport.importing') : t('customerImport.importCsv')}
    </button>
  );
}
