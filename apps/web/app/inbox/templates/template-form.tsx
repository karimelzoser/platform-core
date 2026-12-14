'use client';
import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { useTranslations } from '../../i18n/client';
import { createTemplate, type TemplateState } from './actions';
const initial: TemplateState = {};
export function TemplateForm() {
  const { t } = useTranslations();
  const [state, action] = useActionState(createTemplate, initial);
  return (
    <form action={action} className="customer-form">
      <label>
        {t('templates.name')}
        <input name="name" maxLength={100} required />
      </label>
      <label>
        {t('templates.language')}
        <select name="locale" defaultValue="en">
          <option value="en">English</option>
          <option value="ar">العربية</option>
        </select>
      </label>
      <label>
        {t('templates.body')}
        <textarea name="body" maxLength={20000} required />
      </label>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.created ? (
        <p className="merge-success" role="status">
          {t('templates.created')}
        </p>
      ) : null}
      <Submit />
    </form>
  );
}
function Submit() {
  const { t } = useTranslations();
  const { pending } = useFormStatus();
  return (
    <button className="action" type="submit" disabled={pending}>
      {pending ? t('templates.saving') : t('templates.create')}
    </button>
  );
}
