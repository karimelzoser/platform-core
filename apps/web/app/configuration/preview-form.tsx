'use client';

import { useActionState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import {
  previewConfiguration,
  type ConfigurationPreview,
  type ConfigurationPreviewState,
} from './actions';
import { useTranslations } from '../i18n/client';

const initialState: ConfigurationPreviewState = {};

function PreviewTrace({ preview }: { preview: ConfigurationPreview }) {
  return (
    <div role="status">
      <p>
        <strong>{preview.summary}</strong>
      </p>
      {preview.errors.map((error) => (
        <p className="form-error" key={error}>
          {error}
        </p>
      ))}
      {preview.blockedReasons.map((reason) => (
        <p key={reason}>{reason}</p>
      ))}
      {preview.warnings.map((warning) => (
        <p className="identity-muted" key={warning}>
          {warning}
        </p>
      ))}
      <ol>
        {preview.steps.map((step) => (
          <li key={step.sequence}>
            <p>{step.plain}</p>
            <ul>
              {step.lines.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
            <p className="identity-muted">{step.effect}</p>
          </li>
        ))}
      </ol>
      {preview.effects.plain.map((line) => (
        <p className="identity-muted" key={line}>
          {line}
        </p>
      ))}
      <p className="identity-muted">{preview.approval.plain}</p>
    </div>
  );
}

function PreviewButton({ label }: { label: string }) {
  const { pending } = useFormStatus();
  const { t } = useTranslations();
  return (
    <button
      className="ds-button ds-button--secondary"
      type="submit"
      formNoValidate
      disabled={pending}
    >
      {pending ? t('configuration.previewing') : label}
    </button>
  );
}

/** Standalone preview for a saved version or blueprint. Changes nothing. */
export function ConfigurationPreviewForm({
  bundleId,
  blueprintId,
  label,
}: {
  bundleId?: string;
  blueprintId?: string;
  label?: string;
}) {
  const { t } = useTranslations();
  const [state, action] = useActionState(previewConfiguration, initialState);
  return (
    <form action={action} className="identity-form">
      {bundleId ? <input type="hidden" name="bundleId" value={bundleId} /> : null}
      {blueprintId ? <input type="hidden" name="blueprintId" value={blueprintId} /> : null}
      <PreviewButton label={label ?? t('configuration.previewButton')} />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.preview ? <PreviewTrace preview={state.preview} /> : null}
    </form>
  );
}

/**
 * A save form with a Preview button beside Save: Preview shows the exact
 * apply-plan trace for the fields as they are now, without saving anything.
 */
export function ConfigurationFormWithPreview({
  saveAction,
  saveLabel,
  saveClassName = 'ds-button ds-button--primary',
  children,
}: {
  saveAction: (formData: FormData) => Promise<void>;
  saveLabel: string;
  saveClassName?: string;
  children: ReactNode;
}) {
  const { t } = useTranslations();
  const [state, previewAction] = useActionState(previewConfiguration, initialState);
  return (
    <form action={saveAction} className="identity-form">
      {children}
      <button className={saveClassName} type="submit">
        {saveLabel}
      </button>
      <button
        className="ds-button ds-button--secondary"
        type="submit"
        formAction={previewAction}
        formNoValidate
      >
        {t('configuration.previewButton')}
      </button>
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.preview ? <PreviewTrace preview={state.preview} /> : null}
    </form>
  );
}
