'use client';

import { useActionState } from 'react';
import { useFormStatus } from 'react-dom';
import {
  createDynamicSegment,
  createStaticSegment,
  evaluateDynamicSegment,
  type CreateSegmentState,
  type EvaluateSegmentState,
} from './actions';
import { useTranslations } from '../i18n/client';
import { translatePlural, type MessageKey } from '../i18n/messages';

const initialState: CreateSegmentState = {};
const initialEvaluationState: EvaluateSegmentState = {};

export function CreateSegmentForm() {
  const { t } = useTranslations();
  const [state, action] = useActionState(createStaticSegment, initialState);
  return (
    <form action={action} className="customer-form">
      <label>
        {t('segments.name')}
        <input name="name" maxLength={100} required />
      </label>
      <label>
        {t('segments.descriptionOptional')}
        <textarea name="description" maxLength={500} />
      </label>
      <Submit labelKey="segments.createStatic" />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.created ? (
        <p className="merge-success" role="status">
          {t('segments.staticCreated')}
        </p>
      ) : null}
    </form>
  );
}

export function CreateDynamicSegmentForm() {
  const { t } = useTranslations();
  const [state, action] = useActionState(createDynamicSegment, initialState);
  return (
    <form action={action} className="customer-form">
      <label>
        {t('segments.name')}
        <input name="name" maxLength={100} required />
      </label>
      <label>
        {t('segments.descriptionOptional')}
        <textarea name="description" maxLength={500} />
      </label>
      <label>
        {t('segments.requiredTagIds')}
        <input name="allTagIds" required />
      </label>
      <p className="muted">{t('segments.tagRuleNote')}</p>
      <Submit labelKey="segments.createDynamic" />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.created ? (
        <p className="merge-success" role="status">
          {t('segments.dynamicCreated')}
        </p>
      ) : null}
    </form>
  );
}

export function EvaluateDynamicSegmentForm({ segmentId }: { segmentId: string }) {
  const { locale } = useTranslations();
  const [state, action] = useActionState(evaluateDynamicSegment, initialEvaluationState);
  return (
    <form action={action} className="inline-action-form">
      <input type="hidden" name="segmentId" value={segmentId} />
      <EvaluateSubmit />
      {state.error ? (
        <p className="form-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.memberCount !== undefined ? (
        <p className="merge-success" role="status">
          {translatePlural(locale, 'segments.evaluated', state.memberCount)}
        </p>
      ) : null}
    </form>
  );
}

function Submit({ labelKey }: { labelKey: MessageKey }) {
  const { t } = useTranslations();
  const { pending } = useFormStatus();
  return (
    <button className="action" type="submit" disabled={pending}>
      {pending ? t('segments.creating') : t(labelKey)}
    </button>
  );
}

function EvaluateSubmit() {
  const { t } = useTranslations();
  const { pending } = useFormStatus();
  return (
    <button className="action" type="submit" disabled={pending}>
      {pending ? t('segments.evaluating') : t('segments.evaluate')}
    </button>
  );
}
