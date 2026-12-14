import assert from 'node:assert/strict';
import test from 'node:test';
import { ticketSlaSummary } from './tickets.service.js';

const now = new Date('2026-12-14T12:00:00Z');
const minutes = (value: number) => new Date(now.getTime() + value * 60_000);

function ticket(overrides: Partial<Parameters<typeof ticketSlaSummary>[0]> = {}) {
  return {
    status: 'OPEN',
    firstResponseDueAt: minutes(120),
    resolutionDueAt: minutes(1440),
    firstResponseAt: null,
    slaPausedAt: null,
    resolvedAt: null,
    ...overrides,
  };
}

void test('sla summary tracks first response until answered, then resolution', () => {
  assert.deepEqual(ticketSlaSummary(ticket(), now), {
    state: 'ON_TRACK',
    clock: 'FIRST_RESPONSE',
    dueAt: minutes(120),
  });
  assert.deepEqual(ticketSlaSummary(ticket({ firstResponseAt: minutes(-10) }), now), {
    state: 'ON_TRACK',
    clock: 'RESOLUTION',
    dueAt: minutes(1440),
  });
});

void test('sla summary flags due soon and breached clocks', () => {
  assert.equal(
    ticketSlaSummary(ticket({ firstResponseDueAt: minutes(30) }), now).state,
    'DUE_SOON',
  );
  assert.equal(
    ticketSlaSummary(ticket({ firstResponseDueAt: minutes(60) }), now).state,
    'DUE_SOON',
  );
  assert.equal(
    ticketSlaSummary(ticket({ firstResponseDueAt: minutes(-1) }), now).state,
    'BREACHED',
  );
});

void test('paused and resolved tickets never report a false breach', () => {
  const overdue = { firstResponseDueAt: minutes(-500) };
  assert.equal(ticketSlaSummary(ticket({ ...overdue, status: 'PENDING' }), now).state, 'PAUSED');
  assert.equal(
    ticketSlaSummary(ticket({ ...overdue, slaPausedAt: minutes(-5) }), now).state,
    'PAUSED',
  );
  assert.equal(
    ticketSlaSummary(ticket({ ...overdue, status: 'RESOLVED', resolvedAt: minutes(-5) }), now)
      .state,
    'MET',
  );
});

void test('tickets without sla clocks report NONE', () => {
  assert.deepEqual(
    ticketSlaSummary(ticket({ firstResponseDueAt: null, resolutionDueAt: null }), now),
    { state: 'NONE', clock: null, dueAt: null },
  );
  // Answered but no resolution clock configured.
  assert.equal(
    ticketSlaSummary(ticket({ firstResponseAt: minutes(-10), resolutionDueAt: null }), now).state,
    'NONE',
  );
});
