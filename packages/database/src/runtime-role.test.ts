import assert from 'node:assert/strict';
import test from 'node:test';
import { runtimeDatabaseRoleViolations } from './index.js';

void test('a NOBYPASSRLS non-owner runtime role has no violations', () => {
  assert.deepEqual(
    runtimeDatabaseRoleViolations({
      roleName: 'platform_app',
      bypassRls: false,
      superuser: false,
      ownedPublicTables: 0,
    }),
    [],
  );
});

void test('BYPASSRLS, superuser, and table ownership are each violations', () => {
  const violations = runtimeDatabaseRoleViolations({
    roleName: 'platform_migrator',
    bypassRls: true,
    superuser: true,
    ownedPublicTables: 42,
  });
  assert.equal(violations.length, 3);
  assert.match(violations.join(' '), /BYPASSRLS/);
  assert.match(violations.join(' '), /superuser/);
  assert.match(violations.join(' '), /owns 42 public table/);
});
