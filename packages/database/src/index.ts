import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';

const { Pool } = pg;

export interface DatabaseContext {
  tenantId: string;
  actorId: string | null;
  subject: string;
  requestId: string;
}

export interface SubjectDatabaseContext {
  actorId: string | null;
  subject: string;
  requestId: string;
}

export type PlatformDatabase = Kysely<Record<string, never>>;
export type PlatformTransaction = Transaction<Record<string, never>>;

const poolByDatabase = new WeakMap<PlatformDatabase, InstanceType<typeof Pool>>();

export interface DatabasePoolOptions {
  /** Max pooled connections per process (DATABASE_POOL_MAX). Default 10. */
  readonly maxConnections?: number;
  /** Fail fast instead of queueing forever when the pool is saturated. */
  readonly connectionTimeoutMillis?: number;
  /** Close idle connections so replicas do not hold the DB hostage. */
  readonly idleTimeoutMillis?: number;
}

export function createDatabase(
  connectionString: string,
  options: DatabasePoolOptions | number = {},
): PlatformDatabase {
  const resolved = typeof options === 'number' ? { maxConnections: options } : options;
  const pool = new Pool({
    connectionString,
    max: resolved.maxConnections ?? 10,
    connectionTimeoutMillis: resolved.connectionTimeoutMillis ?? 10_000,
    idleTimeoutMillis: resolved.idleTimeoutMillis ?? 30_000,
  });
  const database: PlatformDatabase = new Kysely<Record<string, never>>({
    dialect: new PostgresDialect({ pool }),
  });
  poolByDatabase.set(database, pool);
  return database;
}

export interface DatabasePoolStats {
  total: number;
  idle: number;
  waiting: number;
}

/** Pool saturation for /metrics; null for databases not built here. */
export function databasePoolStats(database: PlatformDatabase): DatabasePoolStats | null {
  const pool = poolByDatabase.get(database);
  if (!pool) return null;
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}

/**
 * Installs RLS context with PostgreSQL's transaction-local helper. Callers
 * cannot accidentally leak tenant context across pooled connections.
 */
export async function withTenantTransaction<T>(
  db: PlatformDatabase,
  context: DatabaseContext,
  operation: (transaction: PlatformTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction().execute(async (transaction) => {
    await sql`select platform.set_request_context(
      ${context.tenantId}::uuid,
      ${context.actorId}::uuid,
      ${context.subject},
      ${context.requestId}
    )`.execute(transaction);
    return operation(transaction);
  });
}

/**
 * Authenticated identity work such as organization discovery, tenant creation,
 * and invitation acceptance must work before a tenant has been selected. This
 * helper deliberately installs subject/request context with a null tenant; only
 * explicitly designed SECURITY DEFINER functions may cross tenant RLS from it.
 */
export async function withSubjectTransaction<T>(
  db: PlatformDatabase,
  context: SubjectDatabaseContext,
  operation: (transaction: PlatformTransaction) => Promise<T>,
): Promise<T> {
  return db.transaction().execute(async (transaction) => {
    await sql`select platform.set_request_context(
      null::uuid,
      ${context.actorId}::uuid,
      ${context.subject},
      ${context.requestId}
    )`.execute(transaction);
    return operation(transaction);
  });
}

export async function destroyDatabase(db: PlatformDatabase): Promise<void> {
  await db.destroy();
}

export interface RuntimeDatabaseRoleReport {
  readonly roleName: string;
  readonly bypassRls: boolean;
  readonly superuser: boolean;
  readonly ownedPublicTables: number;
}

/**
 * The runtime role must stay NOBYPASSRLS, non-superuser, and must not own
 * tenant tables: a table owner bypasses RLS on tables without FORCE ROW
 * LEVEL SECURITY, so pointing DATABASE_URL at the migrator/owner role would
 * silently disable tenant isolation.
 */
export function runtimeDatabaseRoleViolations(report: RuntimeDatabaseRoleReport): string[] {
  const violations: string[] = [];
  if (report.bypassRls) violations.push(`role ${report.roleName} has BYPASSRLS`);
  if (report.superuser) violations.push(`role ${report.roleName} is a superuser`);
  if (report.ownedPublicTables > 0)
    violations.push(
      `role ${report.roleName} owns ${String(report.ownedPublicTables)} public table(s)`,
    );
  return violations;
}

export async function inspectRuntimeDatabaseRole(
  db: PlatformDatabase,
): Promise<RuntimeDatabaseRoleReport> {
  const result = await sql<{
    role_name: string;
    bypass_rls: boolean;
    superuser: boolean;
    owned_public_tables: number;
  }>`select current_user as role_name,
      r.rolbypassrls as bypass_rls,
      r.rolsuper as superuser,
      (select count(*)::int from pg_tables
        where schemaname = 'public' and tableowner = current_user) as owned_public_tables
    from pg_roles r
    where r.rolname = current_user`.execute(db);
  const row = result.rows[0];
  if (!row) throw new Error('Could not inspect the runtime database role');
  return {
    roleName: row.role_name,
    bypassRls: row.bypass_rls,
    superuser: row.superuser,
    ownedPublicTables: row.owned_public_tables,
  };
}

/**
 * Boot-time assertion. With `enforce` (production) any violation throws and
 * the process refuses to boot; otherwise violations are returned so the
 * caller can log a warning in development/test.
 */
export async function assertRuntimeDatabaseRole(
  db: PlatformDatabase,
  options: { readonly enforce: boolean },
): Promise<readonly string[]> {
  const violations = runtimeDatabaseRoleViolations(await inspectRuntimeDatabaseRole(db));
  if (options.enforce && violations.length > 0) {
    throw new Error(
      `Refusing to boot with an unsafe runtime database role: ${violations.join('; ')}`,
    );
  }
  return violations;
}

export { resolveTenantAccess, type TenantAccess } from './access.js';
// CompiledQuery.raw executes a pre-built parameterized statement (bound
// values only, never interpolation) — used by the knowledge search query
// builder in @platform/knowledge.
export { CompiledQuery, sql } from 'kysely';
