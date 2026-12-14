'use client';

import { useActionState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { useTranslations } from '../i18n/client';
import { testAutomation, type AutomationTestRunState } from './actions';

const initialState: AutomationTestRunState = {};

function TestButton() {
  const { pending } = useFormStatus();
  const { t } = useTranslations();
  return (
    <button className="ds-button ds-button--secondary" type="submit" disabled={pending}>
      {pending ? t('automations.test.testing') : t('automations.test.button')}
    </button>
  );
}

/**
 * Test-run form: the page renders typed synthetic-value fields for the
 * trigger as children; submitting shows the plain step-by-step trace of
 * what the real run would do. No run is saved and no action executes.
 */
export function AutomationTestRunForm({ children }: { children: ReactNode }) {
  const { t } = useTranslations();
  const [state, action] = useActionState(testAutomation, initialState);
  const result = state.result;
  return (
    <form action={action} className="identity-form">
      {children}
      <TestButton />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {result ? (
        <div role="status">
          <p>
            <strong>{result.summary}</strong>
          </p>
          {result.errors.map((error) => (
            <p className="form-error" key={error}>
              {error}
            </p>
          ))}
          {result.warnings.map((warning) => (
            <p className="identity-muted" key={warning}>
              {warning}
            </p>
          ))}
          <ol>
            {result.trace.map((step) => (
              <li key={step.sequence}>{step.plain}</li>
            ))}
          </ol>
          {result.wouldExecute.length > 0 ? (
            <p className="identity-muted">
              {t('automations.test.wouldRun', {
                list: result.wouldExecute
                  .map((entry) =>
                    entry.approvalRequired
                      ? t('automations.test.afterApproval', { label: entry.label })
                      : entry.label,
                  )
                  .join('; '),
              })}
            </p>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
