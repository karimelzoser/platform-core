'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import { useTranslations } from '../../i18n/client';
import { assignCustomerToSegment, type SegmentAssignmentState } from './segment-actions';

const initialState: SegmentAssignmentState = {};

interface StaticSegment {
  id: string;
  name: string;
}

export function SegmentAssignmentForm({
  customerId,
  segments,
}: {
  customerId: string;
  segments: readonly StaticSegment[];
}) {
  const { t } = useTranslations();
  const [state, action] = useActionState(assignCustomerToSegment, initialState);
  if (!segments.length) return <p className="muted">{t('customerDetail.noStaticSegments')}</p>;

  return (
    <form action={action} className="customer-form">
      <input type="hidden" name="customerId" value={customerId} />
      <label>
        {t('customerDetail.addToSegment')}
        <select name="segmentId" defaultValue="" required>
          <option disabled value="">
            {t('customerDetail.selectSegment')}
          </option>
          {segments.map((segment) => (
            <option key={segment.id} value={segment.id}>
              {segment.name}
            </option>
          ))}
        </select>
      </label>
      <Submit />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.assigned !== undefined ? (
        <p className="merge-success" role="status">
          {state.assigned
            ? t('customerDetail.addedToSegment')
            : t('customerDetail.alreadyInSegment')}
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
      {pending ? t('customerDetail.adding') : t('customerDetail.addCustomer')}
    </button>
  );
}
