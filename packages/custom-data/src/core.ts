/**
 * Custom Data domain rules (workstream 12, first increment).
 *
 * A tenant defines object types with typed fields; records may only carry
 * values for declared, active fields, each value strictly matching its field
 * type. There is no arbitrary SQL and no free-form JSON blob: unknown fields,
 * wrong types and undeclared select options are rejected here before any
 * persistence, and the database repeats the same checks (migration 0057).
 *
 * Schema evolution is additive only in this increment: fields are added or
 * deprecated, never dropped and never re-typed. Adding a required field to a
 * type that already has records is rejected because it would silently make
 * every existing record invalid; add it as optional instead.
 */

export const FIELD_TYPES = ['text', 'number', 'boolean', 'date', 'select', 'relation'] as const;
export type CustomFieldType = (typeof FIELD_TYPES)[number];

export const RELATION_TARGETS = ['customer', 'conversation', 'order', 'ticket'] as const;
export type RelationTarget = (typeof RELATION_TARGETS)[number];

export const MAX_FIELDS_PER_TYPE = 50;
export const MAX_SELECT_OPTIONS = 100;
export const DEFAULT_TEXT_MAX_LENGTH = 2000;
export const MAX_TEXT_MAX_LENGTH = 10_000;

const KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Keys a tenant field/object may not reuse because records already carry them. */
const RESERVED_KEYS = new Set([
  'id',
  'tenant_id',
  'object_type_id',
  'record_id',
  'field_id',
  'status',
  'version',
  'created_at',
  'updated_at',
  'deleted_at',
]);

export type CustomDataErrorCode =
  | 'invalid_input'
  | 'object_type_not_found'
  | 'field_not_found'
  | 'record_not_found'
  | 'object_type_key_exists'
  | 'field_key_exists'
  | 'unique_violation'
  | 'permission_denied'
  | 'object_type_archived'
  | 'relation_not_found';

export class CustomDataError extends Error {
  public constructor(
    public readonly code: CustomDataErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CustomDataError';
  }
}

function invalid(message: string): CustomDataError {
  return new CustomDataError('invalid_input', message);
}

export interface FieldDefinitionInput {
  key: string;
  label: string;
  type: CustomFieldType;
  required?: boolean | undefined;
  unique?: boolean | undefined;
  searchable?: boolean | undefined;
  /** Select only: the complete list of allowed values. */
  options?: readonly string[] | undefined;
  /** Relation only: which core entity the value references. */
  relationTarget?: RelationTarget | undefined;
  /** Text only. */
  maxLength?: number | undefined;
  /** Number only. */
  min?: number | undefined;
  max?: number | undefined;
}

/** A field definition with every option resolved; what persistence stores. */
export interface NormalizedField {
  key: string;
  label: string;
  type: CustomFieldType;
  required: boolean;
  unique: boolean;
  searchable: boolean;
  options: readonly string[] | null;
  relationTarget: RelationTarget | null;
  maxLength: number | null;
  min: number | null;
  max: number | null;
}

export interface StoredField extends NormalizedField {
  id: string;
  status: 'active' | 'deprecated';
  position: number;
}

export type CustomValue = string | number | boolean;

export function isFieldType(value: unknown): value is CustomFieldType {
  return typeof value === 'string' && (FIELD_TYPES as readonly string[]).includes(value);
}

export function isRelationTarget(value: unknown): value is RelationTarget {
  return typeof value === 'string' && (RELATION_TARGETS as readonly string[]).includes(value);
}

export function assertValidKey(key: string, label: string): string {
  if (!KEY_PATTERN.test(key) || RESERVED_KEYS.has(key))
    throw invalid(
      `${label} key must start with a letter and use lowercase letters, digits and underscores (max 64), and must not be a reserved name`,
    );
  return key;
}

export function normalizeObjectTypeInput(input: {
  key: string;
  name: string;
  description?: string | undefined;
  fields: readonly FieldDefinitionInput[];
}): { key: string; name: string; description: string | null; fields: NormalizedField[] } {
  const key = assertValidKey(input.key, 'Object type');
  const name = input.name.trim();
  if (name.length < 1 || name.length > 160)
    throw invalid('Object type name must be 1-160 characters');
  const description = input.description?.trim() || null;
  if (description && description.length > 1000)
    throw invalid('Object type description must be at most 1000 characters');
  if (input.fields.length < 1 || input.fields.length > MAX_FIELDS_PER_TYPE)
    throw invalid(`An object type needs 1-${String(MAX_FIELDS_PER_TYPE)} fields`);
  const fields = input.fields.map((field) => normalizeField(field));
  const seen = new Set<string>();
  for (const field of fields) {
    if (seen.has(field.key))
      throw new CustomDataError('field_key_exists', `Field key "${field.key}" is used twice`);
    seen.add(field.key);
  }
  return { key, name, description, fields };
}

export function normalizeField(input: FieldDefinitionInput): NormalizedField {
  const key = assertValidKey(input.key, 'Field');
  const label = input.label.trim();
  if (label.length < 1 || label.length > 160) throw invalid('Field label must be 1-160 characters');
  if (!isFieldType(input.type))
    throw invalid(`Field "${key}" type must be one of: ${FIELD_TYPES.join(', ')}`);
  const unique = input.unique ?? false;
  if (unique && input.type === 'boolean')
    throw invalid(`Field "${key}": a yes/no field cannot be unique`);

  let options: readonly string[] | null = null;
  if (input.type === 'select') {
    const raw = input.options ?? [];
    const cleaned = raw.map((option) => option.trim());
    if (cleaned.length < 2 || cleaned.length > MAX_SELECT_OPTIONS)
      throw invalid(`Field "${key}" needs 2-${String(MAX_SELECT_OPTIONS)} choices`);
    if (cleaned.some((option) => option.length < 1 || option.length > 160))
      throw invalid(`Field "${key}" choices must be 1-160 characters`);
    if (new Set(cleaned).size !== cleaned.length)
      throw invalid(`Field "${key}" choices must not repeat`);
    options = cleaned;
  } else if (input.options !== undefined) {
    throw invalid(`Field "${key}": choices only apply to a choice field`);
  }

  let relationTarget: RelationTarget | null = null;
  if (input.type === 'relation') {
    if (!isRelationTarget(input.relationTarget))
      throw invalid(`Field "${key}" must say what it links to: ${RELATION_TARGETS.join(', ')}`);
    relationTarget = input.relationTarget;
  } else if (input.relationTarget !== undefined) {
    throw invalid(`Field "${key}": a link target only applies to a link field`);
  }

  let maxLength: number | null = null;
  if (input.type === 'text') {
    maxLength = input.maxLength ?? DEFAULT_TEXT_MAX_LENGTH;
    if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > MAX_TEXT_MAX_LENGTH)
      throw invalid(`Field "${key}" max length must be 1-${String(MAX_TEXT_MAX_LENGTH)}`);
  } else if (input.maxLength !== undefined) {
    throw invalid(`Field "${key}": max length only applies to a text field`);
  }

  let min: number | null = null;
  let max: number | null = null;
  if (input.type === 'number') {
    if (input.min !== undefined) {
      if (!Number.isFinite(input.min)) throw invalid(`Field "${key}" minimum must be a number`);
      min = input.min;
    }
    if (input.max !== undefined) {
      if (!Number.isFinite(input.max)) throw invalid(`Field "${key}" maximum must be a number`);
      max = input.max;
    }
    if (min !== null && max !== null && min > max)
      throw invalid(`Field "${key}" minimum cannot be above its maximum`);
  } else if (input.min !== undefined || input.max !== undefined) {
    throw invalid(`Field "${key}": minimum/maximum only apply to a number field`);
  }

  return {
    key,
    label,
    type: input.type,
    required: input.required ?? false,
    // A unique field is always looked up by value, so it is searchable too.
    unique,
    searchable: unique || (input.searchable ?? false),
    options,
    relationTarget,
    maxLength,
    min,
    max,
  };
}

/**
 * Additive-only schema widening guard for adding one field to an existing
 * type. A key is never reused (even after deprecation, old values still
 * carry it), the field cap holds, and a required field cannot be added once
 * records exist.
 */
export function assertAddFieldAllowed(
  existing: readonly StoredField[],
  field: NormalizedField,
  recordCount: number,
): void {
  if (existing.length >= MAX_FIELDS_PER_TYPE)
    throw invalid(`An object type can have at most ${String(MAX_FIELDS_PER_TYPE)} fields`);
  if (existing.some((candidate) => candidate.key === field.key))
    throw new CustomDataError(
      'field_key_exists',
      `Field key "${field.key}" already exists on this object type`,
    );
  if (field.required && recordCount > 0)
    throw invalid(
      `Field "${field.key}" cannot be required: this object type already has records. Add it as optional.`,
    );
}

/** Strictly validate one value against its field; returns the stored value. */
export function validateValue(field: NormalizedField, value: unknown): CustomValue {
  switch (field.type) {
    case 'text': {
      if (typeof value !== 'string') throw invalid(`Field "${field.key}" must be text`);
      const text = value.trim();
      if (field.required && text.length === 0) throw invalid(`Field "${field.key}" is required`);
      if (text.length > (field.maxLength ?? DEFAULT_TEXT_MAX_LENGTH))
        throw invalid(
          `Field "${field.key}" must be at most ${String(field.maxLength ?? DEFAULT_TEXT_MAX_LENGTH)} characters`,
        );
      return text;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value))
        throw invalid(`Field "${field.key}" must be a number`);
      if (field.min !== null && value < field.min)
        throw invalid(`Field "${field.key}" must be at least ${String(field.min)}`);
      if (field.max !== null && value > field.max)
        throw invalid(`Field "${field.key}" must be at most ${String(field.max)}`);
      return value;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') throw invalid(`Field "${field.key}" must be true or false`);
      return value;
    }
    case 'date': {
      if (typeof value !== 'string' || !isCalendarDate(value))
        throw invalid(`Field "${field.key}" must be a date like 2026-12-14`);
      return value;
    }
    case 'select': {
      if (typeof value !== 'string' || !(field.options ?? []).includes(value))
        throw invalid(`Field "${field.key}" must be one of: ${(field.options ?? []).join(', ')}`);
      return value;
    }
    case 'relation': {
      if (typeof value !== 'string' || !UUID_PATTERN.test(value))
        throw invalid(
          `Field "${field.key}" must reference a ${field.relationTarget ?? 'record'} by id`,
        );
      return value.toLowerCase();
    }
  }
}

export function isCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

/**
 * Validate a record's values against the active schema.
 * - create (`partial: false`): every required field must be present.
 * - update (`partial: true`): only provided fields are checked; `null`
 *   clears an optional field and is rejected for a required one.
 * Unknown keys and deprecated fields are always rejected. The result maps
 * field key to the normalized value, or `null` for an explicit clear.
 */
export function validateRecordValues(
  fields: readonly StoredField[],
  values: Record<string, unknown>,
  options: { partial: boolean },
): Map<string, CustomValue | null> {
  const byKey = new Map(fields.map((field) => [field.key, field]));
  const normalized = new Map<string, CustomValue | null>();
  for (const [key, value] of Object.entries(values)) {
    const field = byKey.get(key);
    if (!field) throw invalid(`Unknown field "${key}" for this object type`);
    if (field.status !== 'active') throw invalid(`Field "${key}" is deprecated and cannot be set`);
    if (value === null || value === undefined) {
      if (field.required) throw invalid(`Field "${key}" is required`);
      normalized.set(key, null);
      continue;
    }
    normalized.set(key, validateValue(field, value));
  }
  if (!options.partial) {
    for (const field of fields) {
      if (field.status === 'active' && field.required && !normalized.has(field.key))
        throw invalid(`Field "${field.key}" is required`);
    }
  }
  return normalized;
}

/**
 * Canonical string stored beside a unique field's value so the database can
 * enforce uniqueness with one partial unique index across all field types.
 * Text/select compare exactly (after trimming); numbers compare by value, so
 * 1 and 1.0 collide as they should.
 */
export function uniqueKeyFor(field: NormalizedField, value: CustomValue): string {
  return `${field.type}:${String(value)}`;
}

export interface RecordFilter {
  field: StoredField;
  value: CustomValue;
}

/**
 * Parse `filter.<fieldKey>=<raw>` query parameters. Only declared, active,
 * searchable (or unique) fields may be filtered; anything else is a 400,
 * never a silent ignore. Raw strings are coerced strictly per field type.
 */
export function parseRecordFilters(
  fields: readonly StoredField[],
  query: Record<string, string>,
): RecordFilter[] {
  const byKey = new Map(fields.map((field) => [field.key, field]));
  const filters: RecordFilter[] = [];
  for (const [name, raw] of Object.entries(query)) {
    if (!name.startsWith('filter.')) continue;
    const key = name.slice('filter.'.length);
    const field = byKey.get(key);
    if (!field) throw invalid(`Unknown filter field "${key}"`);
    if (field.status !== 'active')
      throw invalid(`Field "${key}" is deprecated and cannot be filtered`);
    if (!field.searchable && !field.unique)
      throw invalid(`Field "${key}" is not searchable; mark it searchable to filter by it`);
    filters.push({ field, value: coerceFilterValue(field, raw) });
  }
  return filters;
}

function coerceFilterValue(field: StoredField, raw: string): CustomValue {
  switch (field.type) {
    case 'number': {
      const parsed = Number(raw.trim());
      if (!raw.trim() || !Number.isFinite(parsed) || /[^0-9.-]/.test(raw.trim()))
        throw invalid(`Filter "${field.key}" must be a number`);
      return validateValue(field, parsed);
    }
    case 'boolean': {
      if (raw !== 'true' && raw !== 'false')
        throw invalid(`Filter "${field.key}" must be true or false`);
      return raw === 'true';
    }
    default:
      return validateValue(field, raw);
  }
}
