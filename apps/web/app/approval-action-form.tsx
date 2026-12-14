'use client';

import { useRouter } from 'next/navigation';
import { useActionState, useEffect, useRef, useState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import type { ApprovalActionState } from './approval-action-state';
import { useTranslations } from './i18n/client';
import { checkApprovalStatus } from './approvals/actions';
import {
  forgetPendingApproval,
  readPendingApproval,
  rememberPendingApproval,
  type PendingApproval,
} from './pending-approvals';

export interface ApprovalSubmitButton {
  label: string;
  /** Label once approved, e.g. "Refund now". Defaults to "<label> now". */
  finishLabel?: string | undefined;
  name?: string;
  value?: string;
  className?: string;
}

const initialState: ApprovalActionState = { status: 'idle' };

/*
 * One click on the real action. If a second person must approve, the backend
 * answers 202 and this shows a plain "Waiting for approval" with a Check
 * button, remembering the request in this browser keyed by action + resource
 * (the identifier is never shown and never pasted). The submitted fields are
 * remembered too and locked, so finishing replays exactly what was approved,
 * even after a reload. Rejected/expired clears the wait with a plain note.
 */
export function ApprovalActionForm({
  action,
  approvalAction,
  resourceId,
  className,
  submitLabel,
  finishLabel,
  submitClassName = 'ds-button ds-button--primary',
  buttons,
  disabled = false,
  children,
}: {
  action: (state: ApprovalActionState, formData: FormData) => Promise<ApprovalActionState>;
  /** Stable key for this action, e.g. "returns.request.review". */
  approvalAction: string;
  /** Stable key for the thing acted on, e.g. the return request id. */
  resourceId: string;
  className?: string;
  submitLabel?: string;
  finishLabel?: string;
  submitClassName?: string;
  /** Use instead of submitLabel when the form has decision buttons. */
  buttons?: ApprovalSubmitButton[];
  disabled?: boolean;
  children?: ReactNode;
}) {
  const router = useRouter();
  const { t } = useTranslations();
  const [state, formAction] = useActionState(action, initialState);
  const formRef = useRef<HTMLFormElement>(null);
  const submittedRef = useRef<Pick<PendingApproval, 'fields' | 'submitter'>>({});
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [chosen, setChosen] = useState<PendingApproval['submitter']>(undefined);
  const [pendingFields, setPendingFields] = useState<Record<string, string[]>>({});
  const [approved, setApproved] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  // Restore a remembered wait (and the exact submitted fields) on arrival.
  useEffect(() => {
    const pending = readPendingApproval(approvalAction, resourceId);
    if (!pending) return;
    setPendingId(pending.approvalId);
    setChosen(pending.submitter);
    setPendingFields(pending.fields ?? {});
    if (pending.fields && formRef.current) restoreFields(formRef.current, pending.fields);
  }, [approvalAction, resourceId]);

  useEffect(() => {
    if (state.status === 'waiting' && state.approvalId) {
      rememberPendingApproval({
        approvalId: state.approvalId,
        action: approvalAction,
        resourceId,
        requestedAt: new Date().toISOString(),
        ...submittedRef.current,
      });
      setPendingId(state.approvalId);
      setChosen(submittedRef.current.submitter);
      setPendingFields(submittedRef.current.fields ?? {});
      setApproved(false);
      setNote(null);
    }
    if (state.status === 'done') {
      forgetPendingApproval(approvalAction, resourceId);
      setPendingId(null);
      setChosen(undefined);
      setPendingFields({});
      setApproved(false);
      setNote(null);
      router.refresh();
    }
  }, [state, approvalAction, resourceId, router]);

  async function check() {
    if (!pendingId) return;
    setChecking(true);
    const status = await checkApprovalStatus(pendingId);
    setChecking(false);
    if (status === 'APPROVED') {
      setApproved(true);
      setNote(t('approvalForm.approvedPress'));
    } else if (status === 'REJECTED' || status === 'EXPIRED') {
      forgetPendingApproval(approvalAction, resourceId);
      setPendingId(null);
      setChosen(undefined);
      setPendingFields({});
      setApproved(false);
      setNote(t(status === 'REJECTED' ? 'approvalForm.rejected' : 'approvalForm.expired'));
    } else if (status === 'CONSUMED') {
      forgetPendingApproval(approvalAction, resourceId);
      setPendingId(null);
      setChosen(undefined);
      setPendingFields({});
      setApproved(false);
      setNote(t('approvalForm.alreadyDone'));
      router.refresh();
    } else if (status === 'REQUESTED') {
      setNote(t('approvalForm.stillWaiting'));
    } else {
      // Cannot read the list from here; let the person try finishing —
      // the backend still refuses if it was not approved.
      setApproved(true);
      setNote(t('approvalForm.ifApprovedPress'));
    }
  }

  const waiting = Boolean(pendingId) && !approved;
  const specs: ApprovalSubmitButton[] = buttons ?? [
    { label: submitLabel ?? t('approvalForm.save'), finishLabel, className: submitClassName },
  ];

  return (
    <>
      <form
        action={formAction}
        className={className}
        ref={formRef}
        onSubmit={(event) => {
          submittedRef.current = captureSubmission(event.currentTarget, event.nativeEvent);
        }}
      >
        {pendingId ? <input type="hidden" name="approvalId" value={pendingId} /> : null}
        {/*
          Disabled fields are not submitted, so while locked the exact
          submitted values ride along as hidden mirrors outside the fieldset.
          The chosen decision button supplies its own name/value.
        */}
        {pendingId
          ? Object.entries(pendingFields)
              .filter(([name]) => name !== chosen?.name)
              .flatMap(([name, values]) =>
                values.map((value, index) => (
                  <input key={`${name}-${String(index)}`} type="hidden" name={name} value={value} />
                )),
              )
          : null}
        {/* Locked while waiting/approved so finishing replays what was approved. */}
        <fieldset className="approval-fields" disabled={Boolean(pendingId)}>
          {children}
        </fieldset>
        {specs.length === 1 ? (
          <SubmitButton
            spec={specs[0] as ApprovalSubmitButton}
            approved={approved}
            disabled={disabled || waiting}
          />
        ) : (
          <div className="identity-actions-row">
            {specs.map((spec) => (
              <SubmitButton
                key={`${spec.name ?? ''}:${spec.value ?? spec.label}`}
                spec={spec}
                approved={approved}
                disabled={
                  disabled ||
                  waiting ||
                  // Only the chosen decision can finish an approved request.
                  (Boolean(pendingId) &&
                    Boolean(chosen) &&
                    (spec.name !== chosen?.name || spec.value !== chosen?.value))
                }
              />
            ))}
          </div>
        )}
      </form>
      {pendingId ? (
        <p className="identity-muted" role="status">
          {waiting ? (
            <>
              {t('approvalForm.waitingIn')} <a href="/approvals">{t('approvals.title')}</a>.{' '}
            </>
          ) : null}
          <button
            className="ds-button ds-button--secondary"
            disabled={checking}
            onClick={() => void check()}
            type="button"
          >
            {checking ? t('approvalForm.checking') : t('approvalForm.check')}
          </button>
        </p>
      ) : null}
      {note ? (
        <p className="identity-muted" role="status">
          {note}
        </p>
      ) : null}
      {state.status === 'done' && state.message ? (
        <p className="identity-muted" role="status">
          {state.message}
        </p>
      ) : null}
      {state.status === 'done' && state.secretOnce ? (
        <div className="identity-notice" role="status">
          <p>{t('approvalForm.secretOnce')}</p>
          <p>
            <code dir="ltr">{state.secretOnce}</code>
          </p>
        </div>
      ) : null}
      {state.status === 'error' && state.message ? (
        <p className="form-error" role="alert">
          {state.message}
        </p>
      ) : null}
    </>
  );
}

function SubmitButton({
  spec,
  approved,
  disabled,
}: {
  spec: ApprovalSubmitButton;
  approved: boolean;
  disabled: boolean;
}) {
  const { pending } = useFormStatus();
  const { t } = useTranslations();
  return (
    <button
      className={spec.className ?? 'ds-button ds-button--primary'}
      disabled={disabled || pending}
      name={spec.name}
      value={spec.value}
      type="submit"
    >
      {pending
        ? t('common.working')
        : approved
          ? (spec.finishLabel ?? t('approvalForm.finishNow', { label: spec.label }))
          : spec.label}
    </button>
  );
}

function captureSubmission(
  form: HTMLFormElement,
  nativeEvent: Event,
): Pick<PendingApproval, 'fields' | 'submitter'> {
  const submitter = (nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
  const data = submitter ? new FormData(form, submitter) : new FormData(form);
  const fields: Record<string, string[]> = {};
  for (const [name, value] of data.entries()) {
    if (name === 'approvalId' || typeof value !== 'string') continue;
    fields[name] = [...(fields[name] ?? []), value];
  }
  return {
    fields,
    ...(submitter?.name ? { submitter: { name: submitter.name, value: submitter.value } } : {}),
  };
}

function restoreFields(form: HTMLFormElement, fields: Record<string, string[]>): void {
  for (const element of form.elements) {
    if (
      !(
        element instanceof HTMLInputElement ||
        element instanceof HTMLSelectElement ||
        element instanceof HTMLTextAreaElement
      ) ||
      !element.name ||
      element.name === 'approvalId'
    ) {
      continue;
    }
    const values = fields[element.name];
    if (
      element instanceof HTMLInputElement &&
      (element.type === 'checkbox' || element.type === 'radio')
    ) {
      element.checked = Boolean(values?.includes(element.value));
    } else if (element instanceof HTMLSelectElement && element.multiple) {
      for (const option of element.options)
        option.selected = Boolean(values?.includes(option.value));
    } else if (values?.[0] !== undefined) {
      element.value = values[0];
    }
  }
}
