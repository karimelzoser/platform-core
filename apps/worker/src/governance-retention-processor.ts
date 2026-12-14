import { sql, type PlatformDatabase } from '@platform/database';

/**
 * Retention purge (workstream 17). The worker only calls
 * governance.purge_retention_batch (migration 0061): the SECURITY
 * DEFINER function re-checks enabled tenant policies and floors,
 * deletes in bounded SKIP LOCKED batches, expires export payloads,
 * and records counts in governance.purge_runs. No enabled policy =
 * nothing deleted. Re-runs are idempotent. The runtime role itself
 * still cannot DELETE the purged tables.
 */

export interface PurgeBatchResult {
  dataClass: string;
  tenantId: string;
  deletedCount: number;
}

export interface GovernanceRetentionStore {
  purgeBatch(limit: number): Promise<PurgeBatchResult[]>;
}

export class GovernanceRetentionProcessor {
  private readonly store: GovernanceRetentionStore;

  public constructor(
    database: PlatformDatabase,
    private readonly options: { store?: GovernanceRetentionStore; batchLimit?: number } = {},
  ) {
    this.store = options.store ?? new SqlGovernanceRetentionStore(database);
  }

  /** One bounded batch across tenants; returns rows deleted. */
  public async processBatch(): Promise<number> {
    const results = await this.store.purgeBatch(this.options.batchLimit ?? 500);
    return results.reduce((total, result) => total + result.deletedCount, 0);
  }
}

class SqlGovernanceRetentionStore implements GovernanceRetentionStore {
  public constructor(private readonly database: PlatformDatabase) {}

  public async purgeBatch(limit: number): Promise<PurgeBatchResult[]> {
    const result = await sql<{
      data_class: string;
      tenant_id: string;
      deleted_count: number;
    }>`select data_class, tenant_id, deleted_count
       from governance.purge_retention_batch(${limit})`.execute(this.database);
    return result.rows.map((row) => ({
      dataClass: row.data_class,
      tenantId: row.tenant_id,
      deletedCount: row.deleted_count,
    }));
  }
}
