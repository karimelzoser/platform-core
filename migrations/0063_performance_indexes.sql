-- Performance indexes (queue item 21).
--
-- Probe basis (code inspection; no production EXPLAIN was run):
-- 1. Inbox list (MessagingService.listConversations) orders by
--    last_message_at DESC NULLS LAST, id DESC. The existing inbox index
--    is (tenant_id, status, last_message_at DESC), which only serves
--    that ordering when a status filter is present; the default
--    unfiltered inbox sorts. This index serves the default ordering
--    directly under the tenant predicate/RLS.
-- 2. The per-conversation timeline lateral (max inbound / max outbound
--    sent_at) and the unanswered-inbound count filter messages by
--    (tenant_id, conversation_id, direction) and take max(sent_at).
--    The existing timeline index (tenant_id, conversation_id, sent_at)
--    cannot seek by direction, so each lateral scans the whole
--    conversation. Adding direction before sent_at DESC turns both
--    maxima into index endpoint lookups.
--
-- Both are plain CREATE INDEX inside the migration transaction (the
-- migration runner applies files transactionally, so CONCURRENTLY is
-- not available). On a large production messages table this takes a
-- write lock for the build duration: schedule it in a quiet window, or
-- split it out and run CREATE INDEX CONCURRENTLY manually before
-- applying this file (IF NOT EXISTS makes that safe).

BEGIN;

CREATE INDEX IF NOT EXISTS messaging_conversations_inbox_order_idx
  ON messaging.conversations (tenant_id, last_message_at DESC NULLS LAST, id DESC);

CREATE INDEX IF NOT EXISTS messaging_messages_direction_timeline_idx
  ON messaging.messages (tenant_id, conversation_id, direction, sent_at DESC);

COMMIT;
