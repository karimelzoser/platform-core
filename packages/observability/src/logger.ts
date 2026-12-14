import { sanitizeForAudit } from '@platform/command-execution';

/**
 * The one shared structured logger for API and worker (queue item 20).
 *
 * Every line is one JSON object: timestamp, level, service, event, plus
 * caller fields. Fields pass through the audit sanitizer (credential keys
 * and credential-shaped values, reused from @platform/command-execution)
 * and then a log-specific PII pass: payload-shaped keys (body, headers,
 * payload, message content, email, phone, name, address, ip, user agent)
 * are dropped to a marker, and email/phone-shaped substrings in remaining
 * strings are masked. tenantId/requestId/traceId are correlation ids and
 * are kept deliberately — they are how one request is followed across
 * API -> command -> outbox -> worker. Secrets and customer payloads must
 * never be logged; this redaction is the safety net, not permission.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function parseLogLevel(value: string | undefined): LogLevel {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error'
    ? value
    : 'info';
}

const PII_KEY =
  /^(?:body|headers?|payload|content|message|text|email|e[-_]?mail|phone|mobile|name|first[-_]?name|last[-_]?name|address|ip|ip[-_]?address|user[-_]?agent|query|url|path|notes?|description|title)$/iu;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const PHONE_PATTERN = /(?:\+?\d[\d\s-]{7,}\d)/gu;
const MAX_STRING_LENGTH = 500;
const MAX_FIELDS = 40;

function maskPiiString(value: string): string {
  // Correlation ids (UUID / trace / span hex) are not phone numbers.
  if (/^(?:[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{32}|[0-9a-f]{16})$/iu.test(value)) return value;
  const masked = value.replace(EMAIL_PATTERN, '[email]').replace(PHONE_PATTERN, (match) =>
    // Only mask digit runs that look like a phone number, not ids/counts:
    // at least 9 digits once separators are removed.
    match.replace(/\D/gu, '').length >= 9 ? '[phone]' : match,
  );
  return masked.length > MAX_STRING_LENGTH ? `${masked.slice(0, MAX_STRING_LENGTH)}…` : masked;
}

function redactPii(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return maskPiiString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => redactPii(entry, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, MAX_FIELDS)
      .map(([key, entry]) => [key, PII_KEY.test(key) ? '[redacted]' : redactPii(entry, depth + 1)]),
  );
}

/** Redact one log field bag: audit sanitizer first, then the PII pass. */
export function redactLogFields(fields: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeForAudit(fields);
  const redacted = redactPii(sanitized, 0);
  return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : {};
}

/** Safe error shape: name + redacted bounded message, never a stack. */
export function describeError(error: unknown): { errorName: string; errorMessage: string } {
  if (error instanceof Error) {
    return {
      errorName: error.name.slice(0, 100),
      errorMessage: maskPiiString(
        String(sanitizeForAudit(error.message)).slice(0, MAX_STRING_LENGTH),
      ),
    };
  }
  return { errorName: 'UnknownError', errorMessage: 'Unknown error' };
}

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface LoggerOptions {
  service: string;
  level?: LogLevel;
  bindings?: Record<string, unknown>;
  /** Line sink; defaults to stdout (stderr for warn/error). Tests inject. */
  sink?: (line: string, level: LogLevel) => void;
  now?: () => Date;
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_ORDER[options.level ?? 'info'];
  const bindings = options.bindings ?? {};
  const sink =
    options.sink ??
    ((line: string, level: LogLevel) => {
      (level === 'warn' || level === 'error' ? process.stderr : process.stdout).write(`${line}\n`);
    });
  const now = options.now ?? (() => new Date());

  const write = (level: LogLevel, event: string, fields: Record<string, unknown>): void => {
    if (LEVEL_ORDER[level] < threshold) return;
    const entry = {
      timestamp: now().toISOString(),
      level,
      service: options.service,
      event: /^[a-z][a-z0-9_.-]{1,127}$/u.test(event) ? event : 'log_event',
      ...redactLogFields({ ...bindings, ...fields }),
    };
    sink(JSON.stringify(entry), level);
  };

  return {
    debug: (event, fields = {}) => {
      write('debug', event, fields);
    },
    info: (event, fields = {}) => {
      write('info', event, fields);
    },
    warn: (event, fields = {}) => {
      write('warn', event, fields);
    },
    error: (event, fields = {}) => {
      write('error', event, fields);
    },
    child: (childBindings) =>
      createLogger({
        ...options,
        bindings: { ...bindings, ...childBindings },
      }),
  };
}
