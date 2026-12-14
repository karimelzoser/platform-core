import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DATA_CLASSIFICATION } from './classification.js';
import {
  EXPORT_SECTION_LIMIT,
  GovernanceError,
  RETENTION_CLASSES,
  buildCustomerExport,
  retentionChangeRisk,
  retentionCutoff,
  sanitizeExportValue,
  validateConsentUpdate,
  validateRetentionPolicy,
} from './core.js';

void describe('classification gate', () => {
  void it('every table created by a migration is classified, and nothing is stale', async () => {
    const migrationsDirectory = resolve(
      fileURLToPath(new URL('.', import.meta.url)),
      '../../../migrations',
    );
    const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith('.sql'));
    const created = new Set<string>();
    for (const file of files) {
      const sql = await readFile(resolve(migrationsDirectory, file), 'utf8');
      for (const match of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_]+\.[a-z_]+)/gu)) {
        if (match[1]) created.add(match[1]);
      }
    }
    const classified = new Set(DATA_CLASSIFICATION.map((entry) => entry.table));
    const unclassified = [...created].filter((table) => !classified.has(table));
    assert.deepEqual(
      unclassified,
      [],
      `New table(s) must be classified in packages/governance/src/classification.ts: ${unclassified.join(', ')}`,
    );
    const stale = [...classified].filter((table) => !created.has(table));
    assert.deepEqual(stale, [], `Classification entries with no table: ${stale.join(', ')}`);
    assert.equal(classified.size, DATA_CLASSIFICATION.length, 'duplicate classification entries');
  });

  void it('tenant-owned entries are complete; exemptions say why', () => {
    for (const entry of DATA_CLASSIFICATION) {
      assert.ok(entry.purpose.length > 0, entry.table);
      if (!entry.tenantOwned) assert.ok(entry.exemptReason, `${entry.table} needs a reason`);
    }
    const byRetention = new Map<string, number>();
    for (const entry of DATA_CLASSIFICATION)
      byRetention.set(entry.retentionClass, (byRetention.get(entry.retentionClass) ?? 0) + 1);
    for (const policy of RETENTION_CLASSES)
      assert.ok((byRetention.get(policy.dataClass) ?? 0) > 0, policy.dataClass);
  });
});

void describe('retention policy validation', () => {
  void it('refuses below-floor retention for audit, usage and invoices', () => {
    for (const [dataClass, days] of [
      ['audit', 364],
      ['usage', 30],
      ['invoices', 2554],
      ['messages', 29],
    ] as const) {
      assert.throws(
        () => validateRetentionPolicy({ dataClass, enabled: true, retainDays: days }),
        GovernanceError,
        dataClass,
      );
    }
    assert.equal(
      validateRetentionPolicy({ dataClass: 'audit', enabled: true, retainDays: 365 }).retainDays,
      365,
    );
  });

  void it('disabled means keep forever; enabled needs days', () => {
    assert.deepEqual(
      validateRetentionPolicy({ dataClass: 'messages', enabled: false, retainDays: null }),
      { dataClass: 'messages', enabled: false, retainDays: null },
    );
    assert.throws(
      () => validateRetentionPolicy({ dataClass: 'messages', enabled: true, retainDays: null }),
      GovernanceError,
    );
    assert.throws(
      () => validateRetentionPolicy({ dataClass: 'keep', enabled: true, retainDays: 90 }),
      GovernanceError,
    );
  });

  void it('enabling or shortening is HIGH; disabling or lengthening is MEDIUM', () => {
    const on = { dataClass: 'messages' as const, enabled: true, retainDays: 90 };
    assert.equal(retentionChangeRisk(null, on), 'HIGH');
    assert.equal(retentionChangeRisk({ enabled: false, retainDays: null }, on), 'HIGH');
    assert.equal(retentionChangeRisk({ enabled: true, retainDays: 180 }, on), 'HIGH');
    assert.equal(
      retentionChangeRisk({ enabled: true, retainDays: 90 }, { ...on, retainDays: 180 }),
      'MEDIUM',
    );
    assert.equal(
      retentionChangeRisk({ enabled: true, retainDays: 90 }, { ...on, enabled: false }),
      'MEDIUM',
    );
  });

  void it('cutoff is retain-days before now', () => {
    const now = new Date('2026-12-14T00:00:00.000Z');
    assert.equal(retentionCutoff(now, 30).toISOString(), '2026-11-14T00:00:00.000Z');
  });
});

void describe('customer export document', () => {
  void it('bounds sections, reports truncation and strips secret-shaped fields', () => {
    const messages = Array.from({ length: EXPORT_SECTION_LIMIT + 5 }, (_, index) => ({
      id: String(index),
      body: 'hello',
      api_key_hash: 'must-not-leave',
      nested: { accessToken: 'must-not-leave', keep: 'yes' },
    }));
    const document = buildCustomerExport({
      customerId: 'customer-1',
      generatedAt: new Date('2026-12-14T00:00:00.000Z'),
      sections: { profile: [{ displayName: 'Amina' }], messages },
    });
    assert.equal(document.counts.messages, EXPORT_SECTION_LIMIT);
    assert.deepEqual(document.truncatedSections, ['messages']);
    assert.equal(document.counts.orders, 0);
    const serialized = JSON.stringify(document);
    assert.ok(!serialized.includes('must-not-leave'));
    assert.ok(serialized.includes('Amina'));
  });

  void it('sanitizer keeps ordinary customer fields', () => {
    assert.deepEqual(sanitizeExportValue({ email: 'a@example.com', password: 'x' }), {
      email: 'a@example.com',
    });
  });
});

void describe('consent update validation', () => {
  void it('staff can record opt-out with a source, never opt-in', () => {
    assert.deepEqual(
      validateConsentUpdate({
        channel: 'WHATSAPP',
        status: 'OPTED_OUT',
        source: 'customer request',
        reason: 'asked to stop',
      }),
      {
        channel: 'WHATSAPP',
        status: 'OPTED_OUT',
        source: 'customer request',
        reason: 'asked to stop',
      },
    );
    assert.throws(
      () => validateConsentUpdate({ channel: 'WHATSAPP', status: 'OPTED_IN', source: 'staff' }),
      /only come from the customer/u,
    );
    assert.throws(
      () => validateConsentUpdate({ channel: 'WHATSAPP', status: 'OPTED_OUT', source: ' ' }),
      GovernanceError,
    );
  });
});
