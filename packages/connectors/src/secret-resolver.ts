import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { z } from 'zod';

/**
 * Protected secret resolution (workstream 7, audit P0-1/P1-4).
 *
 * A `secretReference` is a typed, opaque pointer — never a secret value:
 *
 *   secret://<backend>/<name>[@<version>]
 *
 * - `backend` selects a {@link SecretBackend}. `env` is implemented today;
 *   external managers (Vault/KMS/…) plug in behind the same interface and
 *   fail closed until one is configured.
 * - `name` is a bounded path of `[A-Za-z0-9._-]` segments. It identifies the
 *   secret inside the backend; it is not itself secret material, but it is
 *   still never returned by ordinary APIs or written to audit/outbox payloads
 *   (callers persist only a fingerprint).
 * - `version` pins an exact secret version for rotation: rotate by storing
 *   the new value under a new version, pointing the connection at
 *   `…@v2`, validating, then revoking `v1` in the backend. An unversioned
 *   reference resolves the backend's current value.
 *
 * Resolution happens only at the provider-call boundary, after the domain
 * command has been authorized, approved and committed. A resolved value is
 * wrapped in {@link ResolvedSecret}, which redacts itself from string
 * conversion, JSON serialization and inspection; the raw value is available
 * only through an explicit `reveal()` at the narrow call site.
 *
 * Fail-closed rule: a missing, empty or unresolvable secret is an error in
 * every environment, production included. There is no empty-string or
 * fixture fallback for real adapters.
 */

const backendPattern = /^[a-z][a-z0-9-]{0,31}$/u;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const versionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

function splitSecretReference(
  value: string,
): { backend: string; name: string; version: string | undefined } | undefined {
  if (!value.startsWith('secret://')) return undefined;
  const rest = value.slice('secret://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  const backend = rest.slice(0, slash);
  const path = rest.slice(slash + 1);
  const at = path.lastIndexOf('@');
  const name = at === -1 ? path : path.slice(0, at);
  const version = at === -1 ? undefined : path.slice(at + 1);
  if (!backendPattern.test(backend)) return undefined;
  if (name.length === 0 || name.length > 256 || !namePattern.test(name)) return undefined;
  if (name.includes('..') || name.includes('//') || name.endsWith('/')) return undefined;
  if (version !== undefined && !versionPattern.test(version)) return undefined;
  return { backend, name, version };
}

export const secretReferenceSchema = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .refine((value) => splitSecretReference(value) !== undefined, {
    message: 'secretReference must be a typed secret:// reference, never a raw secret value',
  });

export interface SecretReference {
  readonly backend: string;
  readonly name: string;
  readonly version: string | undefined;
  /** The canonical reference string as stored on the connection. */
  readonly reference: string;
}

export type SecretResolutionErrorCode =
  | 'INVALID_REFERENCE'
  | 'SECRET_NOT_FOUND'
  | 'SECRET_BACKEND_UNAVAILABLE';

export class SecretResolutionError extends Error {
  public override readonly name = 'SecretResolutionError';

  public constructor(
    public readonly code: SecretResolutionErrorCode,
    /** Short fingerprint of the reference; never the reference or value. */
    public readonly referenceFingerprint: string,
  ) {
    super(`Secret resolution failed (${code}) for reference ${referenceFingerprint}`);
  }
}

export function secretReferenceFingerprint(reference: string): string {
  return createHash('sha256').update(reference).digest('hex').slice(0, 16);
}

export function parseSecretReference(reference: string): SecretReference {
  const parsed = secretReferenceSchema.safeParse(reference);
  const parts = parsed.success ? splitSecretReference(parsed.data) : undefined;
  if (!parsed.success || !parts) {
    throw new SecretResolutionError('INVALID_REFERENCE', secretReferenceFingerprint(reference));
  }
  return { ...parts, reference: parsed.data };
}

export function isSecretReference(value: string): boolean {
  return secretReferenceSchema.safeParse(value).success;
}

/**
 * A resolved secret value. Redacts itself everywhere except an explicit
 * `reveal()` call, so accidental logging/serialization cannot leak it.
 */
export class ResolvedSecret {
  readonly #value: string;

  public constructor(
    value: string,
    public readonly reference: SecretReference,
  ) {
    if (value.length === 0) {
      throw new SecretResolutionError(
        'SECRET_NOT_FOUND',
        secretReferenceFingerprint(reference.reference),
      );
    }
    this.#value = value;
  }

  /** The only way to obtain the raw value. Call at the provider boundary. */
  public reveal(): string {
    return this.#value;
  }

  public toString(): string {
    return '[redacted secret]';
  }

  public toJSON(): string {
    return '[redacted secret]';
  }

  public [inspect.custom](): string {
    return '[redacted secret]';
  }
}

/**
 * Storage backend for secret values. Implementations: {@link EnvSecretBackend}
 * today; an external secret manager (Vault, cloud KMS/Secrets Manager, …)
 * implements this same interface without changing stored references.
 * Return `undefined` for a missing name/version — the resolver fails closed.
 */
export interface SecretBackend {
  readonly key: string;
  get(name: string, version: string | undefined): Promise<string | undefined>;
}

export interface SecretResolver {
  resolve(reference: string): Promise<ResolvedSecret>;
}

/**
 * Environment-backed secret store. The reference name maps deterministically
 * to an environment variable:
 *
 *   secret://env/whatsapp/tenant-a/access-token
 *     -> PLATFORM_SECRET_WHATSAPP_TENANT_A_ACCESS_TOKEN
 *   secret://env/whatsapp/tenant-a/access-token@v2
 *     -> PLATFORM_SECRET_WHATSAPP_TENANT_A_ACCESS_TOKEN__V2
 *
 * (upper-cased, every non-alphanumeric character becomes `_`). Operators
 * provision values through the deployment secret mechanism; values are read
 * at call time so a rotated environment value is picked up without code
 * changes, and versioned references allow overlapping old/new values during
 * rotation.
 */
export class EnvSecretBackend implements SecretBackend {
  public readonly key = 'env';

  public constructor(private readonly environment: Readonly<Record<string, string | undefined>>) {}

  public static environmentVariableName(name: string, version: string | undefined): string {
    const normalize = (value: string): string => value.toUpperCase().replace(/[^A-Z0-9]/gu, '_');
    const base = `PLATFORM_SECRET_${normalize(name)}`;
    return version === undefined ? base : `${base}__${normalize(version)}`;
  }

  public get(name: string, version: string | undefined): Promise<string | undefined> {
    const value = this.environment[EnvSecretBackend.environmentVariableName(name, version)];
    return Promise.resolve(value === undefined || value === '' ? undefined : value);
  }
}

/**
 * Resolves typed references through registered backends. Unknown backends
 * (for example `secret://vault/…` before a Vault backend is configured) and
 * missing values fail closed with a bounded, value-free error.
 */
export class BackendSecretResolver implements SecretResolver {
  private readonly backends: ReadonlyMap<string, SecretBackend>;

  public constructor(backends: readonly SecretBackend[]) {
    this.backends = new Map(backends.map((backend) => [backend.key, backend]));
  }

  public async resolve(reference: string): Promise<ResolvedSecret> {
    const parsed = parseSecretReference(reference);
    const backend = this.backends.get(parsed.backend);
    if (!backend) {
      throw new SecretResolutionError(
        'SECRET_BACKEND_UNAVAILABLE',
        secretReferenceFingerprint(reference),
      );
    }
    const value = await backend.get(parsed.name, parsed.version);
    if (value === undefined || value === '') {
      throw new SecretResolutionError('SECRET_NOT_FOUND', secretReferenceFingerprint(reference));
    }
    return new ResolvedSecret(value, parsed);
  }
}

/** Default resolver: env-backed store over the process environment. */
export function createEnvSecretResolver(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): SecretResolver {
  return new BackendSecretResolver([new EnvSecretBackend(environment)]);
}
