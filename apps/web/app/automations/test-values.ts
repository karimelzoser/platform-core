/**
 * Coerces the test-run form's text inputs into typed synthetic trigger
 * values using the catalog field types. Empty inputs are omitted (the test
 * treats them as empty); a non-numeric value in a number field is passed
 * through as text so the API can reject it with a plain error instead of
 * the form silently dropping it.
 */
export function coerceTestValues(
  fields: readonly { name: string; type: string }[],
  entries: Iterable<readonly [string, string]>,
): Record<string, unknown> {
  const types = new Map(fields.map((field) => [field.name, field.type]));
  const values: Record<string, unknown> = {};
  for (const [name, raw] of entries) {
    const value = raw.trim();
    if (value === '') continue;
    const type = types.get(name);
    if (type === 'number') {
      const parsed = Number(value);
      values[name] = Number.isNaN(parsed) ? value : parsed;
    } else if (type === 'boolean') {
      values[name] = value === 'true' ? true : value === 'false' ? false : value;
    } else {
      values[name] = value;
    }
  }
  return values;
}
