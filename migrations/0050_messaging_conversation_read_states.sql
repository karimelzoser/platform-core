BEGIN;
-- Per-user inbox read/unread state (workstream 2, increment 2).
-- Messaging owns conversations/messages; this table only records, per
-- tenant member, how far that member has read each conversation. A user
-- can only ever change their own row: the canonical mark-read/mark-unread
-- commands bind user_id to the authenticated actor and accept no user id
-- input, and tenant RLS below is the isolation boundary.
--
-- Backfill semantics (no rows are written by this migration): a
-- conversation with no read-state row for a user derives its state from
-- the message timeline -- unread when the newest inbound message is
-- strictly after the newest outbound message (i.e. it is awaiting a
-- reply the user has never opened), read when the last word was outbound
-- or there are no messages. Once a row exists, unread means either
-- explicitly_unread (mark-unread, cleared by mark-read) or an inbound
-- message newer than last_read_at, so a new inbound message re-opens the
-- unread state automatically. The derivation is implemented identically
-- in MessagingService (deriveConversationUnread + list SQL).
--
-- No new permission: marking your own read state is part of viewing the
-- inbox, so the commands reuse messaging.conversations.read (LOW, already
-- granted to every inbox reader since 0002); no catalog or role-template
-- backfill is needed.

CREATE TABLE messaging.conversation_read_states (
  tenant_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  last_read_at timestamptz,
  explicitly_unread boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, conversation_id, user_id),
  FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES messaging.conversations(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, user_id)
    REFERENCES identity.memberships(tenant_id, user_id) ON DELETE CASCADE
);
-- Unread list/badge lookups scan one user's rows within the tenant.
CREATE INDEX messaging_conversation_read_states_user_idx
  ON messaging.conversation_read_states (tenant_id, user_id, conversation_id);
CREATE TRIGGER conversation_read_states_touch_updated_at
  BEFORE UPDATE ON messaging.conversation_read_states
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

ALTER TABLE messaging.conversation_read_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE messaging.conversation_read_states FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON messaging.conversation_read_states
  USING (tenant_id = platform.current_tenant_id())
  WITH CHECK (tenant_id = platform.current_tenant_id());

GRANT SELECT, INSERT, UPDATE ON messaging.conversation_read_states TO platform_app;
REVOKE DELETE, TRUNCATE ON messaging.conversation_read_states FROM platform_app;

COMMIT;
