'use client';

import { useActionState } from 'react';
import { useTranslations } from '../i18n/client';
import { enumLabel } from '../i18n/enums';
import { updateShippingRescueCase, type ShippingActionState } from './actions';

const initialState: ShippingActionState = {};

interface ShippingRescueControlsProps {
  shipmentId: string;
  storeId: string;
  rescueCaseId: string;
  state: string;
  permissions: readonly string[];
}

export function ShippingRescueControls({
  shipmentId,
  storeId,
  rescueCaseId,
  state,
  permissions,
}: ShippingRescueControlsProps) {
  const { locale, t } = useTranslations();
  const [actionState, action] = useActionState(updateShippingRescueCase, initialState);
  const canManage = permissions.includes('shipping.rescue.manage');
  const next =
    state === 'CONTACT_REQUIRED'
      ? {
          state: 'CONTACTED',
          label: t('shipping.rescue.markContacted'),
          summary: 'Buyer contacted and delivery details reviewed from the shipping workspace.',
        }
      : state === 'CONTACTED'
        ? {
            state: 'RESOLVED',
            label: t('shipping.rescue.resolve'),
            summary: 'Delivery rescue completed from the shipping workspace.',
          }
        : undefined;

  if (!canManage) return <p className="muted">{t('shipping.rescue.readOnly')}</p>;
  if (!next)
    return (
      <p className="muted">
        {t('shipping.rescue.noTransition', {
          state: enumLabel(locale, 'rescueState', state),
        })}
      </p>
    );

  return (
    <>
      <form action={action} className="shipping-rescue-actions">
        <input name="shipmentId" type="hidden" value={shipmentId} />
        <input name="storeId" type="hidden" value={storeId} />
        <input name="rescueCaseId" type="hidden" value={rescueCaseId} />
        <input name="state" type="hidden" value={next.state} />
        <input name="summary" type="hidden" value={next.summary} />
        <button className="action" type="submit">
          {next.label}
        </button>
      </form>
      {actionState.error ? (
        <p className="form-error" role="alert">
          {actionState.error}
        </p>
      ) : null}
      {actionState.completed ? (
        <p className="merge-success" role="status">
          {t('shipping.rescue.updated')}
        </p>
      ) : null}
    </>
  );
}
