BEGIN;
-- Custom Data foundation (workstream 12, first increment).
--
-- Tenant-defined object types with typed fields and records, without
-- arbitrary SQL or free-form JSON blobs:
--   1. custom_data.object_types — one row per tenant-defined type (key is
--      unique per tenant, status active/archived; archived rejects writes).
--   2. custom_data.fields — typed field definitions (text/number/boolean/
--      date/select/relation to a core entity). Fields are added or
--      deprecated, never dropped and never re-typed in this increment; a
--      key is never reused, including after deprecation.
--   3. custom_data.records — record headers (soft delete: status/deleted_at,
--      values removed so unique values are freed; the row stays auditable).
--   4. custom_data.record_values — one typed value row per record field,
--      with a dedicated column per type and tenant-qualified foreign keys
--      for relations to crm.customers / messaging.conversations /
--      commerce.orders / tickets.records, so a cross-tenant reference is
--      impossible at the database level. A trigger repeats the application
--      validation (column matches field type, select option membership,
--      relation target, unique_key consistency, deprecated fields reject
--      new values). Uniqueness declared on a field is enforced by a partial
--      unique index over the canonical unique_key; lookup indexes cover
--      every typed column for declared searchable/unique filtering.
--
-- Schema changes go through canonical HIGH commands
-- (custom_data.schema.manage, second-person approval); record writes are
-- MEDIUM and record delete is HIGH (custom_data.tables.write). The three
-- permissions already exist in the 0002 catalog and role templates; this
-- migration only backfills instantiated system roles.
--
-- Every table is tenant-owned with FORCE RLS. The runtime role cannot
-- DELETE definitions or record headers.

CREATE SCHEMA IF NOT EXISTS custom_data;
GRANT USAGE ON SCHEMA custom_data TO platform_app;

CREATE TABLE custom_data.object_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  key text NOT NULL
    CHECK (key ~ '^[a-z][a-z0-9_]{0,63}$'),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR length(description) <= 1000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, key)
);
CREATE TRIGGER custom_data_object_types_touch_updated_at
  BEFORE UPDATE ON custom_data.object_types
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE custom_data.fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  object_type_id uuid NOT NULL,
  key text NOT NULL
    CHECK (key ~ '^[a-z][a-z0-9_]{0,63}$'),
  label text NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 160),
  field_type text NOT NULL
    CHECK (field_type IN ('text', 'number', 'boolean', 'date', 'select', 'relation')),
  required boolean NOT NULL DEFAULT false,
  is_unique boolean NOT NULL DEFAULT false,
  searchable boolean NOT NULL DEFAULT false,
  select_options jsonb
    CHECK (select_options IS NULL OR (
      jsonb_typeof(select_options) = 'array'
      AND jsonb_array_length(select_options) BETWEEN 2 AND 100
    )),
  relation_target text
    CHECK (relation_target IS NULL OR relation_target IN
      ('customer', 'conversation', 'order', 'ticket')),
  max_length integer CHECK (max_length IS NULL OR max_length BETWEEN 1 AND 10000),
  min_value numeric,
  max_value numeric,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
  position integer NOT NULL CHECK (position >= 0),
  deprecated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, object_type_id, id),
  -- A key is never reused, including after deprecation.
  UNIQUE (tenant_id, object_type_id, key),
  FOREIGN KEY (tenant_id, object_type_id)
    REFERENCES custom_data.object_types (tenant_id, id),
  CHECK ((field_type = 'select') = (select_options IS NOT NULL)),
  CHECK ((field_type = 'relation') = (relation_target IS NOT NULL)),
  CHECK (field_type = 'text' OR max_length IS NULL),
  CHECK (field_type = 'number' OR (min_value IS NULL AND max_value IS NULL)),
  CHECK (min_value IS NULL OR max_value IS NULL OR min_value <= max_value),
  CHECK (NOT is_unique OR field_type <> 'boolean'),
  CHECK ((status = 'deprecated') = (deprecated_at IS NOT NULL))
);
CREATE INDEX custom_data_fields_type_position_idx
  ON custom_data.fields (tenant_id, object_type_id, position);
CREATE TRIGGER custom_data_fields_touch_updated_at
  BEFORE UPDATE ON custom_data.fields
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE custom_data.records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  object_type_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by_user_id uuid REFERENCES identity.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, object_type_id, id),
  FOREIGN KEY (tenant_id, object_type_id)
    REFERENCES custom_data.object_types (tenant_id, id),
  CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
);
CREATE INDEX custom_data_records_type_list_idx
  ON custom_data.records (tenant_id, object_type_id, status, created_at DESC, id DESC);
CREATE TRIGGER custom_data_records_touch_updated_at
  BEFORE UPDATE ON custom_data.records
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

CREATE TABLE custom_data.record_values (
  tenant_id uuid NOT NULL REFERENCES identity.organizations(id),
  object_type_id uuid NOT NULL,
  record_id uuid NOT NULL,
  field_id uuid NOT NULL,
  value_text text CHECK (value_text IS NULL OR length(value_text) <= 10000),
  value_number numeric,
  value_boolean boolean,
  value_date date,
  value_customer_id uuid,
  value_conversation_id uuid,
  value_order_id uuid,
  value_ticket_id uuid,
  -- Canonical form of the value, present exactly when the field is unique;
  -- the partial unique index below is the database uniqueness guarantee.
  unique_key text CHECK (unique_key IS NULL OR length(unique_key) <= 10020),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, record_id, field_id),
  FOREIGN KEY (tenant_id, object_type_id, record_id)
    REFERENCES custom_data.records (tenant_id, object_type_id, id),
  FOREIGN KEY (tenant_id, object_type_id, field_id)
    REFERENCES custom_data.fields (tenant_id, object_type_id, id),
  -- Relations are tenant-qualified: referencing another tenant's core
  -- entity cannot satisfy these foreign keys.
  FOREIGN KEY (tenant_id, value_customer_id)
    REFERENCES crm.customers (tenant_id, id),
  FOREIGN KEY (tenant_id, value_conversation_id)
    REFERENCES messaging.conversations (tenant_id, id),
  FOREIGN KEY (tenant_id, value_order_id)
    REFERENCES commerce.orders (tenant_id, id),
  FOREIGN KEY (tenant_id, value_ticket_id)
    REFERENCES tickets.records (tenant_id, id),
  CHECK (num_nonnulls(
    value_text, value_number, value_boolean, value_date,
    value_customer_id, value_conversation_id, value_order_id, value_ticket_id
  ) = 1)
);
CREATE UNIQUE INDEX custom_data_record_values_unique_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, unique_key)
  WHERE unique_key IS NOT NULL;
CREATE INDEX custom_data_record_values_text_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, value_text)
  WHERE value_text IS NOT NULL;
CREATE INDEX custom_data_record_values_number_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, value_number)
  WHERE value_number IS NOT NULL;
CREATE INDEX custom_data_record_values_date_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, value_date)
  WHERE value_date IS NOT NULL;
CREATE INDEX custom_data_record_values_customer_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, value_customer_id)
  WHERE value_customer_id IS NOT NULL;
CREATE INDEX custom_data_record_values_conversation_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, value_conversation_id)
  WHERE value_conversation_id IS NOT NULL;
CREATE INDEX custom_data_record_values_order_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, value_order_id)
  WHERE value_order_id IS NOT NULL;
CREATE INDEX custom_data_record_values_ticket_idx
  ON custom_data.record_values (tenant_id, object_type_id, field_id, value_ticket_id)
  WHERE value_ticket_id IS NOT NULL;
CREATE TRIGGER custom_data_record_values_touch_updated_at
  BEFORE UPDATE ON custom_data.record_values
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Defense in depth behind application validation: the typed column must
-- match the field definition, select values must be declared options,
-- relation values must land in the column for the declared target,
-- unique_key must be present exactly for unique fields, and deprecated
-- fields accept no new or changed values (existing values stay readable
-- until the record is deleted).
CREATE FUNCTION custom_data.validate_record_value()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  field record;
BEGIN
  SELECT * INTO field
  FROM custom_data.fields
  WHERE tenant_id = NEW.tenant_id
    AND object_type_id = NEW.object_type_id
    AND id = NEW.field_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'custom_data field % not found for object type %', NEW.field_id, NEW.object_type_id;
  END IF;
  IF field.status <> 'active' THEN
    RAISE EXCEPTION 'custom_data field % is deprecated', field.key;
  END IF;
  IF field.is_unique AND NEW.unique_key IS NULL THEN
    RAISE EXCEPTION 'custom_data field % is unique and requires unique_key', field.key;
  END IF;
  IF NOT field.is_unique AND NEW.unique_key IS NOT NULL THEN
    RAISE EXCEPTION 'custom_data field % is not unique and must not carry unique_key', field.key;
  END IF;
  CASE field.field_type
    WHEN 'text' THEN
      IF NEW.value_text IS NULL THEN
        RAISE EXCEPTION 'custom_data field % expects a text value', field.key;
      END IF;
      IF field.max_length IS NOT NULL AND length(NEW.value_text) > field.max_length THEN
        RAISE EXCEPTION 'custom_data field % exceeds its max length', field.key;
      END IF;
    WHEN 'number' THEN
      IF NEW.value_number IS NULL THEN
        RAISE EXCEPTION 'custom_data field % expects a number value', field.key;
      END IF;
      IF field.min_value IS NOT NULL AND NEW.value_number < field.min_value THEN
        RAISE EXCEPTION 'custom_data field % is below its minimum', field.key;
      END IF;
      IF field.max_value IS NOT NULL AND NEW.value_number > field.max_value THEN
        RAISE EXCEPTION 'custom_data field % is above its maximum', field.key;
      END IF;
    WHEN 'boolean' THEN
      IF NEW.value_boolean IS NULL THEN
        RAISE EXCEPTION 'custom_data field % expects a boolean value', field.key;
      END IF;
    WHEN 'date' THEN
      IF NEW.value_date IS NULL THEN
        RAISE EXCEPTION 'custom_data field % expects a date value', field.key;
      END IF;
    WHEN 'select' THEN
      IF NEW.value_text IS NULL OR NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(field.select_options) AS option
        WHERE option = NEW.value_text
      ) THEN
        RAISE EXCEPTION 'custom_data field % value is not a declared choice', field.key;
      END IF;
    WHEN 'relation' THEN
      IF (field.relation_target = 'customer' AND NEW.value_customer_id IS NULL)
        OR (field.relation_target = 'conversation' AND NEW.value_conversation_id IS NULL)
        OR (field.relation_target = 'order' AND NEW.value_order_id IS NULL)
        OR (field.relation_target = 'ticket' AND NEW.value_ticket_id IS NULL) THEN
        RAISE EXCEPTION 'custom_data field % expects a % reference', field.key, field.relation_target;
      END IF;
  END CASE;
  RETURN NEW;
END;
$$;
CREATE TRIGGER custom_data_record_values_validate
  BEFORE INSERT OR UPDATE ON custom_data.record_values
  FOR EACH ROW EXECUTE FUNCTION custom_data.validate_record_value();

ALTER TABLE custom_data.object_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_data.object_types FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON custom_data.object_types
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE custom_data.fields ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_data.fields FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON custom_data.fields
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE custom_data.records ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_data.records FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON custom_data.records
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

ALTER TABLE custom_data.record_values ENABLE ROW LEVEL SECURITY;
ALTER TABLE custom_data.record_values FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON custom_data.record_values
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

-- Definitions and record headers are never deleted by the runtime role
-- (fields deprecate, records soft-delete); value rows are removed when a
-- field is cleared or its record is deleted.
GRANT SELECT, INSERT, UPDATE ON custom_data.object_types TO platform_app;
GRANT SELECT, INSERT, UPDATE ON custom_data.fields TO platform_app;
GRANT SELECT, INSERT, UPDATE ON custom_data.records TO platform_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON custom_data.record_values TO platform_app;
REVOKE DELETE, TRUNCATE ON custom_data.object_types, custom_data.fields,
  custom_data.records FROM platform_app;

INSERT INTO identity.role_permissions (tenant_id, role_id, permission_code)
SELECT role.tenant_id, role.id, template_permission.permission_code
FROM identity.roles role
JOIN identity.role_template_permissions template_permission
  ON template_permission.template_code = role.code
WHERE role.is_system = true
  AND template_permission.permission_code IN
    ('custom_data.tables.read', 'custom_data.tables.write', 'custom_data.schema.manage')
ON CONFLICT DO NOTHING;

COMMIT;
