import { BadRequestException } from '@nestjs/common';

/**
 * Shared, bounded list-query parsing for operator list endpoints
 * (inbox, customers, tickets). Every filter is validated here so services
 * only ever receive allowlisted values; invalid input is a 400, never a
 * silent clamp or truncation.
 */

export const MAX_LIST_LIMIT = 100;
export const MAX_LIST_OFFSET = 100_000;
export const MAX_SEARCH_LENGTH = 200;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Trimmed search text, or undefined when absent/blank. */
export function parseSearch(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const search = value.trim();
  if (!search) return undefined;
  if (search.length > MAX_SEARCH_LENGTH)
    throw new BadRequestException(
      `search must contain at most ${String(MAX_SEARCH_LENGTH)} characters`,
    );
  return search;
}

/**
 * ILIKE pattern with LIKE wildcards escaped, so a customer literally named
 * "50%_off" is searchable and "%" cannot widen the match. Pair with
 * `escape '\'` in SQL.
 */
export function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * Digits of a phone-like search ("0100 123-4567" -> "01001234567"), or
 * undefined when the search is not phone-like. Lets operators find a
 * customer by local-format number against stored E.164 values.
 */
export function phoneDigits(search: string): string | undefined {
  if (!/^[+()\-.\s\d]+$/.test(search)) return undefined;
  const digits = search.replace(/\D/g, '');
  return digits.length >= 4 ? digits : undefined;
}

export function parseEnumFilter<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (value === undefined || value === '') return undefined;
  if (!allowed.includes(value as T))
    throw new BadRequestException(`${field} must be one of: ${allowed.join(', ')}`);
  return value as T;
}

export function parseUuidFilter(value: string | undefined, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!UUID_PATTERN.test(value)) throw new BadRequestException(`${field} must be a UUID`);
  return value;
}

/** Assignee filter: a user UUID, or the literal 'unassigned'. */
export function parseAssigneeFilter(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (value === 'unassigned') return 'unassigned';
  return parseUuidFilter(value, 'assigneeId');
}

export interface ListPagination {
  limit: number;
  offset: number;
}

export function parsePagination(
  limit: string | undefined,
  offset: string | undefined,
  defaultLimit = 25,
): ListPagination {
  return {
    limit: parseBoundedInteger(limit, 'limit', defaultLimit, 1, MAX_LIST_LIMIT),
    offset: parseBoundedInteger(offset, 'offset', 0, 0, MAX_LIST_OFFSET),
  };
}

function parseBoundedInteger(
  value: string | undefined,
  field: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value))
    throw new BadRequestException(
      `${field} must be an integer between ${String(minimum)} and ${String(maximum)}`,
    );
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum)
    throw new BadRequestException(
      `${field} must be an integer between ${String(minimum)} and ${String(maximum)}`,
    );
  return parsed;
}
