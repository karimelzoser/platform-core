import { Injectable } from '@nestjs/common';
import type { TenantRequestContext } from '@platform/command-execution';
import { sql, withTenantTransaction } from '@platform/database';
import { ApiDatabaseService } from './api-database.service.js';

/**
 * Tenant-scoped stuck-items visibility (audit P1-7): dead letters, dead or
 * lease-stuck provider actions, and failed/stale outbox events. Read-only
 * reconciliation surface — remediation stays on the canonical commands of
 * the owning module, and payloads are never exposed here. All queries run
 * inside the tenant transaction so RLS is the isolation boundary.
 */

export const STUCK_ITEMS_PERMISSION = 'admin.settings.read';
export const STUCK_ITEMS_LIMIT = 50;
export const STUCK_PROVIDER_LEASE_MINUTES = 15;
export const STALE_OUTBOX_PENDING_MINUTES = 60;

export class OperationsError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'OperationsError';
  }
}

export interface StuckDeadLetter {
  id: string;
  source: string;
  eventType: string | null;
  sourceEventId: string | null;
  errorCode: string | null;
  errorMessage: string;
  attempts: number;
  status: string;
  firstFailedAt: string;
  lastFailedAt: string;
}

export interface StuckProviderAction {
  id: string;
  actionType: string;
  state: string;
  attempts: number;
  lastError: string | null;
  claimedAt: string | null;
  nextAttemptAt: string;
  updatedAt: string;
}

export interface StuckOutboxEvent {
  id: string;
  eventType: string;
  attempts: number;
  lastError: string | null;
  occurredAt: string;
}

export interface StuckItemsSummary {
  generatedAt: string;
  totals: {
    openDeadLetters: number;
    deadLetterProviderActions: number;
    stuckProviderActions: number;
    failedOutboxEvents: number;
    stalePendingOutboxEvents: number;
  };
  deadLetters: StuckDeadLetter[];
  providerActions: StuckProviderAction[];
  failedOutboxEvents: StuckOutboxEvent[];
  /** Item lists are capped; totals are exact. */
  truncated: boolean;
}

export function requireStuckItemsPermission(context: TenantRequestContext): void {
  if (!context.permissions.includes(STUCK_ITEMS_PERMISSION)) {
    throw new OperationsError('Permission denied');
  }
}

@Injectable()
export class OperationsService {
  public constructor(private readonly database: ApiDatabaseService) {}

  public async stuckItems(context: TenantRequestContext): Promise<StuckItemsSummary> {
    requireStuckItemsPermission(context);
    return withTenantTransaction(this.database.database, context, async (transaction) => {
      const totals = await sql<{
        open_dead_letters: number;
        dead_letter_provider_actions: number;
        stuck_provider_actions: number;
        failed_outbox_events: number;
        stale_pending_outbox_events: number;
      }>`
        select
          (select count(*)::integer from platform.dead_letters
            where status in ('OPEN', 'RETRYING')) as open_dead_letters,
          (select count(*)::integer from integrations.provider_actions
            where state = 'DEAD_LETTER') as dead_letter_provider_actions,
          (select count(*)::integer from integrations.provider_actions
            where state = 'RUNNING'
              and claimed_at < now() - make_interval(mins => ${STUCK_PROVIDER_LEASE_MINUTES}))
            as stuck_provider_actions,
          (select count(*)::integer from platform.outbox_events
            where status = 'FAILED') as failed_outbox_events,
          (select count(*)::integer from platform.outbox_events
            where status = 'PENDING'
              and occurred_at < now() - make_interval(mins => ${STALE_OUTBOX_PENDING_MINUTES}))
            as stale_pending_outbox_events
      `.execute(transaction);
      const deadLetters = await sql<{
        id: string;
        source: string;
        event_type: string | null;
        source_event_id: string | null;
        error_code: string | null;
        error_message: string;
        attempts: number;
        status: string;
        first_failed_at: Date;
        last_failed_at: Date;
      }>`
        select id, source, event_type, source_event_id, error_code,
          left(error_message, 500) as error_message, attempts, status,
          first_failed_at, last_failed_at
        from platform.dead_letters
        where status in ('OPEN', 'RETRYING')
        order by last_failed_at desc
        limit ${STUCK_ITEMS_LIMIT}
      `.execute(transaction);
      const providerActions = await sql<{
        id: string;
        action_type: string;
        state: string;
        attempts: number;
        last_error: string | null;
        claimed_at: Date | null;
        next_attempt_at: Date;
        updated_at: Date;
      }>`
        select id, action_type, state, attempts, left(last_error, 500) as last_error,
          claimed_at, next_attempt_at, updated_at
        from integrations.provider_actions
        where state = 'DEAD_LETTER'
           or (state = 'RUNNING'
               and claimed_at < now() - make_interval(mins => ${STUCK_PROVIDER_LEASE_MINUTES}))
        order by updated_at desc
        limit ${STUCK_ITEMS_LIMIT}
      `.execute(transaction);
      const failedOutbox = await sql<{
        id: string;
        event_type: string;
        attempts: number;
        last_error: string | null;
        occurred_at: Date;
      }>`
        select id, event_type, attempts, left(last_error, 500) as last_error, occurred_at
        from platform.outbox_events
        where status = 'FAILED'
        order by occurred_at desc
        limit ${STUCK_ITEMS_LIMIT}
      `.execute(transaction);
      const total = totals.rows[0] ?? {
        open_dead_letters: 0,
        dead_letter_provider_actions: 0,
        stuck_provider_actions: 0,
        failed_outbox_events: 0,
        stale_pending_outbox_events: 0,
      };
      return {
        generatedAt: new Date().toISOString(),
        totals: {
          openDeadLetters: total.open_dead_letters,
          deadLetterProviderActions: total.dead_letter_provider_actions,
          stuckProviderActions: total.stuck_provider_actions,
          failedOutboxEvents: total.failed_outbox_events,
          stalePendingOutboxEvents: total.stale_pending_outbox_events,
        },
        deadLetters: deadLetters.rows.map((row) => ({
          id: row.id,
          source: row.source,
          eventType: row.event_type,
          sourceEventId: row.source_event_id,
          errorCode: row.error_code,
          errorMessage: row.error_message,
          attempts: row.attempts,
          status: row.status,
          firstFailedAt: row.first_failed_at.toISOString(),
          lastFailedAt: row.last_failed_at.toISOString(),
        })),
        providerActions: providerActions.rows.map((row) => ({
          id: row.id,
          actionType: row.action_type,
          state: row.state,
          attempts: row.attempts,
          lastError: row.last_error,
          claimedAt: row.claimed_at?.toISOString() ?? null,
          nextAttemptAt: row.next_attempt_at.toISOString(),
          updatedAt: row.updated_at.toISOString(),
        })),
        failedOutboxEvents: failedOutbox.rows.map((row) => ({
          id: row.id,
          eventType: row.event_type,
          attempts: row.attempts,
          lastError: row.last_error,
          occurredAt: row.occurred_at.toISOString(),
        })),
        truncated:
          total.open_dead_letters > deadLetters.rows.length ||
          total.dead_letter_provider_actions + total.stuck_provider_actions >
            providerActions.rows.length ||
          total.failed_outbox_events > failedOutbox.rows.length,
      };
    });
  }
}
