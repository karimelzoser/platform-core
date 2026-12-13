BEGIN;
-- Forward fix discovered by Campaigns batch dispatch: migration 0013 made
-- (tenant_id, connection_id, provider_message_id) UNIQUE NULLS NOT DISTINCT,
-- which allows only ONE outbound message per connection while its provider
-- id is still null (i.e. every PENDING message). A campaign batch, or any
-- second queued reply on the same connection, violates the constraint.
-- Provider-message deduplication only applies once a provider id exists,
-- so nulls must be distinct. The index keeps the same name and column list,
-- preserving the webhook processor's ON CONFLICT target.


ALTER TABLE messaging.messages
  DROP CONSTRAINT messaging_messages_provider_identity_unique;

CREATE UNIQUE INDEX messaging_messages_provider_identity_unique
  ON messaging.messages (tenant_id, connection_id, provider_message_id);

COMMIT;
