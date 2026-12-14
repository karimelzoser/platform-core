type JsonRecord = Record<string, unknown>;

/**
 * Key names whose values are credentials wherever they appear. Matches
 * camelCase, snake_case and kebab-case spellings (apiKey, api_key,
 * access-key, signingSecret, sessionId, ...). Short words (auth, otp, pin,
 * key) only match as whole words or camelCase suffixes so fields like
 * `authorName`, `shippingId`, `fieldKey` and `monkey` survive.
 */
const sensitiveKey =
  /(?:authorization|cookie|pass(?:word|phrase)?|secret|token|private[-_]?key|credential|api[-_]?key|access[-_]?key|bearer|session|signature|jwt|dsn|connection[-_]?string|(?:^|[-_])(?:auth|otp|pin|key)(?:$|[-_])|(?:Auth|Otp|Pin)$)/i;

/**
 * Credential-shaped values hiding under innocuous keys (notes, URLs,
 * free-text reasons): platform API keys, webhook secrets, bearer tokens,
 * JWTs, URL userinfo passwords and common provider key prefixes. The
 * matched span is replaced; the rest of the string is preserved so audit
 * context stays readable.
 */
const sensitiveValuePatterns: readonly RegExp[] = [
  /prn_live_[a-z2-9]{10}_[A-Za-z0-9_-]+/g,
  /whsec_[A-Za-z0-9_-]+/g,
  /\bBearer\s+[A-Za-z0-9._~-]+/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+@/gi,
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

const MAX_SANITIZE_DEPTH = 32;

function sanitizeString(value: string): string {
  let result = value;
  for (const pattern of sensitiveValuePatterns) {
    result = result.replace(pattern, (match, prefix: unknown) =>
      typeof prefix === 'string' && match.startsWith(prefix)
        ? `${prefix}[REDACTED]@`
        : '[REDACTED]',
    );
  }
  return result;
}

/**
 * Removes credentials from audit/outbox payloads without mutating domain
 * objects. Depth- and cycle-bounded: hostile deeply-nested input degrades
 * to a truncation marker instead of overflowing the stack inside the
 * mutation transaction.
 */
export function sanitizeForAudit(value: unknown): unknown {
  return sanitize(value, 0, new WeakSet());
}

function sanitize(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return sanitizeString(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (depth >= MAX_SANITIZE_DEPTH) return '[TRUNCATED: too deeply nested]';
  if (seen.has(value)) return '[TRUNCATED: circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => sanitize(entry, depth + 1, seen));
    return Object.fromEntries(
      Object.entries(value as JsonRecord).map(([key, nested]) => [
        key,
        sensitiveKey.test(key) ? '[REDACTED]' : sanitize(nested, depth + 1, seen),
      ]),
    );
  } finally {
    seen.delete(value);
  }
}
