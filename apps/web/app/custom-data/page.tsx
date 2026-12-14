import type { Metadata } from 'next';
import Link from 'next/link';
import { ApprovalActionForm } from '../approval-action-form';
import { platformRequest } from '../campaigns/platform-api';
import { formatNumber, type Locale } from '../i18n/locale';
import { translatePlural, type MessageKey, type MessageParams } from '../i18n/messages';
import { getTranslations } from '../i18n/server';
import {
  EmptyState,
  PageHeader,
  PageShell,
  Stack,
  StatusBadge,
  SurfaceCard,
} from '../ui-primitives';
import { addField, createObjectType, createRecord, deleteRecord, deprecateField } from './actions';
import {
  FIELD_TYPE_VALUES,
  RELATION_VALUES,
  fieldTypeLabel,
  formatValue,
  relationLabel,
} from './custom-data-format';

type T = (key: MessageKey, params?: MessageParams) => string;

/** Redirect notice codes from actions.ts -> catalog keys (never raw text). */
const MESSAGE_KEYS: Record<string, MessageKey> = {
  record_added: 'customData.message.recordAdded',
  sign_in: 'common.message.signIn',
  not_configured: 'common.message.notConfigured',
  waiting_approval: 'common.message.waitingApproval',
  failed: 'common.message.failed',
};

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getTranslations();
  return { title: `${t('customData.title')} | ${t('shell.brand')}` };
}
export const dynamic = 'force-dynamic';

interface ObjectType {
  id: string;
  key: string;
  name: string;
  description: string | null;
  status: 'active' | 'archived';
  fieldCount: number;
  recordCount: number;
}

interface Field {
  id: string;
  key: string;
  label: string;
  type: string;
  required: boolean;
  unique: boolean;
  searchable: boolean;
  options: readonly string[] | null;
  relationTarget: string | null;
  status: 'active' | 'deprecated';
}

interface CustomRecord {
  id: string;
  values: Record<string, string | number | boolean>;
  version: number;
}

interface PageProps {
  searchParams: Promise<{ message?: string; typeId?: string }>;
}

export default async function CustomDataPage({ searchParams }: PageProps) {
  const { locale, t } = await getTranslations();
  const { message, typeId } = await searchParams;
  const noticeKey = message ? MESSAGE_KEYS[message] : undefined;
  const typesResult = await platformRequest<{ objectTypes: readonly ObjectType[] }>(
    '/v1/custom-data/object-types',
  );
  if (typesResult.kind !== 'success') {
    return (
      <PageShell>
        <EmptyState
          title={t('customData.unavailableTitle')}
          description={t('customData.unavailableDescription')}
        />
      </PageShell>
    );
  }
  const objectTypes = typesResult.data.objectTypes;
  const selected =
    objectTypes.find((objectType) => objectType.id === typeId) ?? objectTypes[0] ?? null;

  const schemaResult = selected
    ? await platformRequest<{ objectType: ObjectType; fields: readonly Field[] }>(
        `/v1/custom-data/object-types/${encodeURIComponent(selected.id)}`,
      )
    : null;
  const recordsResult = selected
    ? await platformRequest<{ items: readonly CustomRecord[]; total: number }>(
        `/v1/custom-data/object-types/${encodeURIComponent(selected.id)}/records?limit=50`,
      )
    : null;
  const fields = schemaResult?.kind === 'success' ? schemaResult.data.fields : [];
  const activeFields = fields.filter((field) => field.status === 'active');
  const records = recordsResult?.kind === 'success' ? recordsResult.data.items : [];
  const archived = selected?.status === 'archived';

  return (
    <PageShell aria-labelledby="custom-data-title">
      <Stack gap="spacious">
        <PageHeader
          eyebrow={t('customData.eyebrow')}
          title={<span id="custom-data-title">{t('customData.heading')}</span>}
          description={t('customData.description')}
        />
        {noticeKey ? (
          <div className="identity-notice" role="status">
            {t(noticeKey)}
          </div>
        ) : null}

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('customData.listsEyebrow')}</p>
                <h2>{t('customData.pickList')}</h2>
              </div>
            </div>
            {objectTypes.length ? (
              <div className="identity-actions-row">
                {objectTypes.map((objectType) => (
                  <Link
                    key={objectType.id}
                    className={
                      objectType.id === selected?.id
                        ? 'ds-button ds-button--primary'
                        : 'ds-button ds-button--secondary'
                    }
                    href={`/custom-data?typeId=${encodeURIComponent(objectType.id)}`}
                  >
                    <bdi>{objectType.name}</bdi> ({formatNumber(locale, objectType.recordCount)})
                    {objectType.status === 'archived' ? t('customData.archivedSuffix') : ''}
                  </Link>
                ))}
              </div>
            ) : (
              <EmptyState
                title={t('customData.noListsTitle')}
                description={t('customData.noListsDescription')}
              />
            )}
          </Stack>
        </SurfaceCard>

        <SurfaceCard>
          <Stack>
            <div className="identity-section-heading">
              <div>
                <p className="ds-eyebrow">{t('customData.newListEyebrow')}</p>
                <h2>{t('customData.createListTitle')}</h2>
              </div>
              <StatusBadge tone="warning">{t('customData.needsApproval')}</StatusBadge>
            </div>
            <ApprovalActionForm
              action={createObjectType}
              approvalAction="custom_data.object_type.create"
              resourceId="new-object-type"
              className="identity-form"
              submitLabel={t('customData.createList')}
              finishLabel={t('customData.createListNow')}
            >
              <div className="identity-form-grid">
                <div className="identity-field">
                  <label htmlFor="custom-type-name">{t('customData.listName')}</label>
                  <input
                    id="custom-type-name"
                    name="name"
                    required
                    maxLength={160}
                    placeholder={t('customData.listNamePlaceholder')}
                  />
                </div>
              </div>
              <FieldInputs idPrefix="custom-new-field" locale={locale} t={t} />
            </ApprovalActionForm>
          </Stack>
        </SurfaceCard>

        {selected ? (
          <>
            <SurfaceCard>
              <Stack>
                <div className="identity-section-heading">
                  <div>
                    <p className="ds-eyebrow">{t('customData.fieldsEyebrow')}</p>
                    <h2>{t('customData.fieldsTitle', { name: selected.name })}</h2>
                  </div>
                  {archived ? (
                    <StatusBadge tone="neutral">{t('common.archived')}</StatusBadge>
                  ) : null}
                </div>
                <table
                  className="identity-table"
                  aria-label={t('customData.fieldsLabel', { name: selected.name })}
                >
                  <thead>
                    <tr>
                      <th scope="col">{t('customData.field')}</th>
                      <th scope="col">{t('common.type')}</th>
                      <th scope="col">{t('customData.rules')}</th>
                      <th scope="col">{t('common.status')}</th>
                      <th scope="col">{t('common.action')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {fields.map((field) => (
                      <tr key={field.id}>
                        <td>
                          <bdi>{field.label}</bdi>
                        </td>
                        <td>
                          {fieldTypeLabel(locale, field.type)}
                          {field.relationTarget
                            ? ` · ${relationLabel(locale, field.relationTarget)}`
                            : ''}
                          {/* Choice values from the API, shown as returned. */}
                          {field.options ? ` · ${field.options.join(', ')}` : ''}
                        </td>
                        <td>
                          {[
                            field.required ? t('customData.required') : null,
                            field.unique ? t('customData.unique') : null,
                            field.searchable ? t('customData.searchable') : null,
                          ]
                            .filter(Boolean)
                            .join(' · ') || '—'}
                        </td>
                        <td>
                          {field.status === 'active'
                            ? t('customData.inUse')
                            : t('customData.retired')}
                        </td>
                        <td>
                          {field.status === 'active' && !archived ? (
                            <ApprovalActionForm
                              action={deprecateField}
                              approvalAction="custom_data.field.deprecate"
                              resourceId={field.id}
                              submitLabel={t('customData.retire')}
                              finishLabel={t('customData.retireNow')}
                              submitClassName="ds-button ds-button--secondary"
                            >
                              <input type="hidden" name="objectTypeId" value={selected.id} />
                              <input type="hidden" name="fieldId" value={field.id} />
                            </ApprovalActionForm>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {archived ? (
                  <p className="identity-muted">{t('customData.archivedNote')}</p>
                ) : (
                  <ApprovalActionForm
                    action={addField}
                    approvalAction="custom_data.field.add"
                    resourceId={selected.id}
                    className="identity-form"
                    submitLabel={t('customData.addField')}
                    finishLabel={t('customData.addFieldNow')}
                  >
                    <input type="hidden" name="objectTypeId" value={selected.id} />
                    <FieldInputs idPrefix="custom-add-field" locale={locale} t={t} />
                  </ApprovalActionForm>
                )}
              </Stack>
            </SurfaceCard>

            <SurfaceCard>
              <Stack>
                <div className="identity-section-heading">
                  <div>
                    <p className="ds-eyebrow">{t('customData.recordsEyebrow')}</p>
                    <h2>{t('customData.recordsTitle', { name: selected.name })}</h2>
                  </div>
                  <StatusBadge tone="info">
                    {translatePlural(
                      locale,
                      'customData.recordsCount',
                      recordsResult?.kind === 'success' ? recordsResult.data.total : 0,
                    )}
                  </StatusBadge>
                </div>
                {records.length ? (
                  <table
                    className="identity-table"
                    aria-label={t('customData.recordsLabel', { name: selected.name })}
                  >
                    <thead>
                      <tr>
                        {activeFields.map((field) => (
                          <th key={field.id} scope="col">
                            <bdi>{field.label}</bdi>
                          </th>
                        ))}
                        <th scope="col">{t('common.action')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {records.map((record) => (
                        <tr key={record.id}>
                          {activeFields.map((field) => (
                            <td key={field.id}>
                              <bdi>{formatValue(locale, record.values[field.key])}</bdi>
                            </td>
                          ))}
                          <td>
                            <ApprovalActionForm
                              action={deleteRecord}
                              approvalAction="custom_data.record.delete"
                              resourceId={record.id}
                              submitLabel={t('customData.delete')}
                              finishLabel={t('customData.deleteNow')}
                              submitClassName="ds-button ds-button--secondary"
                            >
                              <input type="hidden" name="objectTypeId" value={selected.id} />
                              <input type="hidden" name="recordId" value={record.id} />
                            </ApprovalActionForm>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <EmptyState
                    title={t('customData.noRecordsTitle')}
                    description={t('customData.noRecordsDescription')}
                  />
                )}
                {!archived && activeFields.length ? (
                  <form action={createRecord} className="identity-form">
                    <input type="hidden" name="objectTypeId" value={selected.id} />
                    <div className="identity-form-grid">
                      {activeFields.map((field) => (
                        <RecordFieldInput key={field.id} field={field} locale={locale} t={t} />
                      ))}
                    </div>
                    <button className="ds-button ds-button--primary" type="submit">
                      {t('customData.addRecord')}
                    </button>
                  </form>
                ) : null}
              </Stack>
            </SurfaceCard>
          </>
        ) : null}
      </Stack>
    </PageShell>
  );
}

/** Plain inputs for defining one field (used by create list and add field). */
function FieldInputs({ idPrefix, locale, t }: { idPrefix: string; locale: Locale; t: T }) {
  return (
    <div className="identity-form-grid">
      <div className="identity-field">
        <label htmlFor={`${idPrefix}-label`}>{t('customData.fieldName')}</label>
        <input
          id={`${idPrefix}-label`}
          name="fieldLabel"
          required
          maxLength={160}
          placeholder={t('customData.fieldNamePlaceholder')}
        />
      </div>
      <div className="identity-field">
        <label htmlFor={`${idPrefix}-type`}>{t('customData.fieldType')}</label>
        <select id={`${idPrefix}-type`} name="fieldType" defaultValue="text">
          {FIELD_TYPE_VALUES.map((value) => (
            <option key={value} value={value}>
              {fieldTypeLabel(locale, value)}
            </option>
          ))}
        </select>
      </div>
      <div className="identity-field">
        <label htmlFor={`${idPrefix}-options`}>{t('customData.choicesLabel')}</label>
        <input
          id={`${idPrefix}-options`}
          name="fieldOptions"
          placeholder={t('customData.choicesPlaceholder')}
        />
      </div>
      <div className="identity-field">
        <label htmlFor={`${idPrefix}-relation`}>{t('customData.linksToLabel')}</label>
        <select id={`${idPrefix}-relation`} name="fieldRelationTarget" defaultValue="customer">
          {RELATION_VALUES.map((value) => (
            <option key={value} value={value}>
              {relationLabel(locale, value)}
            </option>
          ))}
        </select>
      </div>
      <div className="identity-field">
        <label>
          <input type="checkbox" name="fieldRequired" /> {t('customData.required')}
        </label>
        <label>
          <input type="checkbox" name="fieldUnique" /> {t('customData.uniqueCheckbox')}
        </label>
        <label>
          <input type="checkbox" name="fieldSearchable" /> {t('customData.searchable')}
        </label>
      </div>
    </div>
  );
}

/** One generated input for adding a record, shaped by the field type. */
function RecordFieldInput({ field, locale, t }: { field: Field; locale: Locale; t: T }) {
  const id = `custom-record-${field.key}`;
  const name = `value:${field.key}`;
  return (
    <div className="identity-field">
      <label htmlFor={id}>
        <bdi>{field.label}</bdi>
        {field.required ? ' *' : ''}
        {field.relationTarget
          ? t('customData.relationIdSuffix', {
              target: relationLabel(locale, field.relationTarget),
            })
          : ''}
      </label>
      <input type="hidden" name={`type:${field.key}`} value={field.type} />
      {field.type === 'select' ? (
        <select id={id} name={name} required={field.required} defaultValue="">
          <option value="">{t('customData.choose')}</option>
          {(field.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : field.type === 'boolean' ? (
        <select id={id} name={name} required={field.required} defaultValue="">
          <option value="">{t('customData.choose')}</option>
          <option value="true">{t('customData.yes')}</option>
          <option value="false">{t('customData.no')}</option>
        </select>
      ) : (
        <input
          id={id}
          name={name}
          required={field.required}
          type={field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'}
          step={field.type === 'number' ? 'any' : undefined}
        />
      )}
    </div>
  );
}
