import assert from 'node:assert/strict';
import test from 'node:test';
import type { TenantRequestContext } from '@platform/command-execution';
import type { ApiDatabaseService } from './api-database.service.js';
import {
  OperationsError,
  OperationsService,
  STUCK_ITEMS_PERMISSION,
  requireStuckItemsPermission,
} from './operations.service.js';

function context(permissions: string[]): TenantRequestContext {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    actorId: '22222222-2222-4222-8222-222222222222',
    subject: 'operator',
    requestId: 'request-1',
    correlationId: 'request-1',
    actorType: 'USER',
    permissions,
  } as TenantRequestContext;
}

void test('stuck-items requires the admin read permission', () => {
  assert.throws(() => {
    requireStuckItemsPermission(context([]));
  }, OperationsError);
  assert.throws(() => {
    requireStuckItemsPermission(context(['crm.customers.read']));
  }, /Permission denied/);
  requireStuckItemsPermission(context([STUCK_ITEMS_PERMISSION]));
});

void test('service denies before touching the database', async () => {
  const database = {
    get database(): never {
      throw new Error('database must not be touched on permission denial');
    },
  } as unknown as ApiDatabaseService;
  const service = new OperationsService(database);
  await assert.rejects(service.stuckItems(context([])), OperationsError);
});
