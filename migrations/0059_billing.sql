BEGIN;
-- Billing / Metering commercial closure (workstream 14, first increment).
--
-- Plans/entitlements live in the versioned code catalog
-- (@platform/billing, PLAN_CATALOG_VERSION 1); this migration stores only
-- tenant state:
--   1. billing.subscriptions — one current subscription per tenant (plan
--      key + catalog/plan versions it was priced under, status
--      trial/active/past_due/cancelled, current period). A tenant with no
--      row is on the implicit trial (starter plan, calendar month) until
--      the first billing command creates the row; history lives in audit
--      + outbox, so plan changes update this row in place.
--   2. billing.invoices — period invoices (draft/issued/paid/void) with
--      the plan/currency snapshot they were priced under. One non-void
--      invoice per tenant per period; numbers are unique per tenant.
--      `paid` records a manual confirmation only — no payment provider
--      is integrated and nothing here charges anyone.
--   3. billing.invoice_lines — plan fee + metered overage lines with
--      exact minor-unit amounts, tenant-qualified FK to the invoice.
--   4. billing.invoice_sequences — per-tenant invoice number counter.
--
-- Usage stays in the canonical append-only ledger
-- (platform.usage_records, 0036): quota checks and invoice overage read
-- it, nothing here copies it. The billing.read / billing.manage
-- permissions already exist in the 0002 catalog and role templates; this
-- migration only backfills instantiated system roles.
--
-- Every table is tenant-owned with FORCE RLS. The runtime role cannot
-- DELETE subscriptions, invoices or lines (void is a status, never a
-- delete), mirroring the usage ledger's append-only rule.

CREATE SCHEMA IF NOT EXISTS billing;
GRANT USAGE ON SCHEMA billing TO platform_app;

CREATE TABLE billing.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  plan_key text NOT NULL CHECK (plan_key ~ '^[a-z][a-z0-9_]{0,63}$'),
  plan_version integer NOT NULL CHECK (plan_version > 0),
  catalog_version integer NOT NULL CHECK (catalog_version > 0),
  status text NOT NULL DEFAULT 'trial'
    CHECK (status IN ('trial', 'active', 'past_due', 'cancelled')),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  trial_ends_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  -- One current subscription per tenant; history is audit/outbox.
  UNIQUE (tenant_id),
  CHECK (period_end > period_start),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
CREATE TRIGGER billing_subscriptions_touch_updated_at
  BEFORE UPDATE ON billing.subscriptions
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE billing.invoice_sequences (
  tenant_id uuid PRIMARY KEY REFERENCES identity.organizations(id),
  next_number bigint NOT NULL DEFAULT 1 CHECK (next_number >= 1)
);

CREATE TABLE billing.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  subscription_id uuid NOT NULL,
  invoice_number text NOT NULL CHECK (invoice_number ~ '^INV-[0-9]{6,}$'),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'issued', 'paid', 'void')),
  plan_key text NOT NULL CHECK (plan_key ~ '^[a-z][a-z0-9_]{0,63}$'),
  plan_version integer NOT NULL CHECK (plan_version > 0),
  catalog_version integer NOT NULL CHECK (catalog_version > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  issued_at timestamptz,
  paid_at timestamptz,
  voided_at timestamptz,
  -- Manual payment confirmation reference only; never a provider charge id
  -- from an integration that does not exist yet.
  payment_reference text
    CHECK (payment_reference IS NULL OR length(trim(payment_reference)) BETWEEN 1 AND 200),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, invoice_number),
  FOREIGN KEY (tenant_id, subscription_id)
    REFERENCES billing.subscriptions (tenant_id, id),
  CHECK (period_end > period_start),
  CHECK (status <> 'draft' OR (issued_at IS NULL AND paid_at IS NULL AND voided_at IS NULL)),
  CHECK (status <> 'issued' OR (issued_at IS NOT NULL AND paid_at IS NULL AND voided_at IS NULL)),
  CHECK (status <> 'paid' OR (issued_at IS NOT NULL AND paid_at IS NOT NULL AND voided_at IS NULL)),
  CHECK (status <> 'void' OR voided_at IS NOT NULL)
);
-- One live invoice per tenant per period; voiding frees the period so a
-- corrected invoice can be generated.
CREATE UNIQUE INDEX billing_invoices_one_live_per_period_idx
  ON billing.invoices (tenant_id, period_start, period_end)
  WHERE status <> 'void';
CREATE INDEX billing_invoices_list_idx
  ON billing.invoices (tenant_id, created_at DESC, id DESC);
CREATE TRIGGER billing_invoices_touch_updated_at
  BEFORE UPDATE ON billing.invoices
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE billing.invoice_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  invoice_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('plan_fee', 'overage')),
  meter_key text CHECK (
    meter_key IS NULL OR meter_key ~ '^[a-z][a-z0-9_.-]{2,127}$'
  ),
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 500),
  quantity numeric(24,8) NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  position integer NOT NULL CHECK (position >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, invoice_id, position),
  FOREIGN KEY (tenant_id, invoice_id)
    REFERENCES billing.invoices (tenant_id, id),
  CHECK ((kind = 'overage') = (meter_key IS NOT NULL))
);
CREATE INDEX billing_invoice_lines_invoice_idx
  ON billing.invoice_lines (tenant_id, invoice_id, position);

ALTER TABLE billing.subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.subscriptions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.subscriptions
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE billing.invoice_sequences ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.invoice_sequences FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.invoice_sequences
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE billing.invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.invoices
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE billing.invoice_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing.invoice_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON billing.invoice_lines
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

-- Billing records are never deleted by the runtime role: subscriptions
-- cancel, invoices void, lines are immutable once written (no UPDATE).
GRANT SELECT, INSERT, UPDATE ON billing.subscriptions TO platform_app;
GRANT SELECT, INSERT, UPDATE ON billing.invoice_sequences TO platform_app;
GRANT SELECT, INSERT, UPDATE ON billing.invoices TO platform_app;
GRANT SELECT, INSERT ON billing.invoice_lines TO platform_app;
REVOKE DELETE, TRUNCATE ON billing.subscriptions, billing.invoice_sequences,
  billing.invoices, billing.invoice_lines FROM platform_app;
REVOKE UPDATE ON billing.invoice_lines FROM platform_app;

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code IN ('billing.read', 'billing.manage')
ON CONFLICT DO NOTHING;

COMMIT;
