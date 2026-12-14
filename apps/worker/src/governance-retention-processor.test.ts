import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PlatformDatabase } from '@platform/database';
import {
  GovernanceRetentionProcessor,
  type GovernanceRetentionStore,
  type PurgeBatchResult,
} from './governance-retention-processor.js';

/**
 * Fixture mirroring purge_retention_batch: each call deletes the next
 * bounded slice of what is past cutoff; a re-run after draining is a
 * no-op (idempotent), and no enabled policy means nothing to delete.
 */
class FixtureStore implements GovernanceRetentionStore {
  public remaining = new Map<string, number>();
  public readonly limits: number[] = [];

  public purgeBatch(limit: number): Promise<PurgeBatchResult[]> {
    this.limits.push(limit);
    const results: PurgeBatchResult[] = [];
    for (const [key, count] of this.remaining) {
      if (count === 0) continue;
      const deleted = Math.min(count, limit);
      this.remaining.set(key, count - deleted);
      const [dataClass, tenantId] = key.split(':') as [string, string];
      results.push({ dataClass, tenantId, deletedCount: deleted });
    }
    return Promise.resolve(results);
  }
}

void describe('governance retention processor', () => {
  void it('purges in bounded batches and is idempotent once drained', async () => {
    const store = new FixtureStore();
    store.remaining.set('messages:tenant-a', 1200);
    store.remaining.set('audit:tenant-a', 10);
    const processor = new GovernanceRetentionProcessor({} as PlatformDatabase, {
      store,
      batchLimit: 500,
    });
    assert.equal(await processor.processBatch(), 510);
    assert.equal(await processor.processBatch(), 500);
    assert.equal(await processor.processBatch(), 200);
    // Drained: further runs delete nothing.
    assert.equal(await processor.processBatch(), 0);
    assert.deepEqual(store.limits, [500, 500, 500, 500]);
  });

  void it('no enabled policy means nothing is deleted', async () => {
    const store = new FixtureStore();
    const processor = new GovernanceRetentionProcessor({} as PlatformDatabase, { store });
    assert.equal(await processor.processBatch(), 0);
  });
});
