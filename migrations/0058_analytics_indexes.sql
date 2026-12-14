BEGIN;
-- Analytics / ROI foundation (workstream 13, first increment).
--
-- No rollup/projection table in this increment: analytics aggregates the
-- already-recorded operational rows directly (tenant predicate + RLS), so
-- numbers are always exact and there is nothing to rebuild or drift. This
-- migration only adds the tenant+time indexes those aggregation queries
-- need where an existing index does not already cover them, and backfills
-- the pre-existing analytics.read permission (0002 catalog + role
-- templates) onto instantiated system roles, mirroring 0057.
--
-- Rollback: drop the analytics_* indexes; the permission backfill is
-- additive and safe to leave.

CREATE INDEX analytics_conversations_tenant_created_idx
  ON messaging.conversations (tenant_id, created_at);
CREATE INDEX analytics_messages_tenant_sent_idx
  ON messaging.messages (tenant_id, direction, sent_at);

CREATE INDEX analytics_tickets_tenant_created_idx
  ON tickets.records (tenant_id, created_at);
CREATE INDEX analytics_tickets_tenant_resolved_idx
  ON tickets.records (tenant_id, resolved_at)
  WHERE resolved_at IS NOT NULL;
CREATE INDEX analytics_tickets_tenant_first_response_idx
  ON tickets.records (tenant_id, first_response_at)
  WHERE first_response_at IS NOT NULL;
CREATE INDEX analytics_ticket_sla_events_tenant_occurred_idx
  ON tickets.sla_events (tenant_id, occurred_at);

CREATE INDEX analytics_campaign_recipients_tenant_sent_idx
  ON campaigns.recipients (tenant_id, sent_at)
  WHERE sent_at IS NOT NULL;
CREATE INDEX analytics_campaign_recipients_tenant_delivered_idx
  ON campaigns.recipients (tenant_id, delivered_at)
  WHERE delivered_at IS NOT NULL;
CREATE INDEX analytics_campaign_recipients_tenant_read_idx
  ON campaigns.recipients (tenant_id, read_at)
  WHERE read_at IS NOT NULL;
CREATE INDEX analytics_campaign_recipients_tenant_failed_idx
  ON campaigns.recipients (tenant_id, failed_at)
  WHERE failed_at IS NOT NULL;
CREATE INDEX analytics_campaign_recipient_events_tenant_type_occurred_idx
  ON campaigns.recipient_events (tenant_id, event_type, occurred_at);
CREATE INDEX analytics_campaign_attributions_tenant_attributed_idx
  ON campaigns.attributions (tenant_id, attributed_at);

CREATE INDEX analytics_orders_tenant_placed_idx
  ON commerce.orders (tenant_id, coalesce(placed_at, created_at));
CREATE INDEX analytics_orders_tenant_cancelled_idx
  ON commerce.orders (tenant_id, cancelled_at)
  WHERE cancelled_at IS NOT NULL;

CREATE INDEX analytics_refunds_tenant_processed_idx
  ON returns.refunds (tenant_id, processed_at)
  WHERE processed_at IS NOT NULL;
CREATE INDEX analytics_recovery_tenant_recovered_idx
  ON recovery.opportunities (tenant_id, recovered_at)
  WHERE recovered_at IS NOT NULL;
CREATE INDEX analytics_sales_opportunities_tenant_closed_idx
  ON sales.opportunities (tenant_id, closed_at)
  WHERE closed_at IS NOT NULL;

CREATE INDEX analytics_automation_runs_tenant_started_idx
  ON automation.runs (tenant_id, started_at);
CREATE INDEX analytics_automation_runs_tenant_finished_idx
  ON automation.runs (tenant_id, finished_at)
  WHERE finished_at IS NOT NULL;

CREATE INDEX analytics_shipments_tenant_delivered_idx
  ON shipping.shipments (tenant_id, delivered_at)
  WHERE delivered_at IS NOT NULL;

-- ai.operator_runs (tenant_id, created_at) and platform.usage_records
-- (tenant_id, occurred_at) are already indexed by 0056 and 0036.

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code = 'analytics.read'
ON CONFLICT DO NOTHING;

COMMIT;
