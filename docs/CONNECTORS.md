# Connector SDK and Production Adapter Contract

`@platform/connectors` owns the canonical boundary between provider payloads and
platform contracts. Provider-specific JSON, auth behavior, rate-limit semantics,
network calls and raw provider errors must not escape this boundary.

This document distinguishes:

1. the **Connector SDK/runtime foundation** already implemented in the repository;
2. deterministic **development fixtures/emulators** used for CI;
3. **real production adapters** required before a provider is claimed for launch.

A development fixture never satisfies a production-adapter release requirement.

## Canonical connector capabilities

A connector implements the relevant subset of:

- validated manifest;
- connection configuration validation;
- connect/auth/OAuth exchange;
- credential refresh/rotation;
- disconnect/uninstall;
- health;
- provider asset discovery;
- webhook registration/unregistration;
- webhook authenticity verification;
- webhook normalization;
- initial backfill;
- incremental sync;
- reconciliation;
- typed provider actions/results;
- provider error mapping;
- rate-limit/retry-after semantics.

## Provider isolation rule

Provider-specific payloads do not become canonical domain contracts.

Correct:

```text
Commerce/Shipping/Messaging command
 -> canonical provider-action contract
 -> connector adapter
 -> provider request
 -> provider response/error
 -> normalized bounded connector result
 -> canonical domain result command
```

Incorrect:

- domain services importing provider SDKs directly;
- storing arbitrary Shopify/Meta/carrier response JSON as canonical business
  state;
- AI or Automation Studio calling provider APIs directly;
- a frontend calling provider APIs with tenant credentials.

## Credentials and secret references

Credentials are received/resolved by secret-management infrastructure and
referenced through opaque secret references such as
`integrations.secret_references`.

Ordinary tenant/business records contain no plaintext provider secret.

The production secret backend may evolve behind the reference abstraction without
changing canonical business records. Connector code may receive a resolved secret
only at the narrow provider-call boundary and must never log/audit/persist raw
secret material.

### Implemented secret resolver (workstream 7, first increment)

`secretReference` is a typed reference, enforced at connect/rotate time:

```text
secret://<backend>/<name>[@<version>]
```

- A raw provider token is rejected before persistence; development fixtures
  accept only `development://…` references and real adapters only
  `secret://…` references. Audit/outbox records carry only a reference
  fingerprint, and ordinary APIs never return the reference.
- Resolution happens at provider-call time through `SecretResolver`
  (`packages/connectors/src/secret-resolver.ts`). The implemented backend is
  environment-backed: `secret://env/whatsapp/tenant-a` reads
  `PLATFORM_SECRET_WHATSAPP_TENANT_A`, and a versioned reference
  `…@v2` reads `…__V2`, so rotation stores the new value under a new version,
  rotates the connection reference, validates post-commit, then revokes the
  old version. External managers (Vault/KMS) implement the same
  `SecretBackend` interface; an unconfigured backend fails closed.
- Missing/empty secrets fail closed in every environment. Resolved values
  are wrapped in a redacting `ResolvedSecret`; errors carry only a bounded
  code and a reference fingerprint.
- Connection settings are bounded (≤32 keys, ≤8 KiB serialized) and each
  real adapter validates its own strict settings schema.

### Implemented real adapter: WhatsApp Cloud API

`whatsapp-cloud-api` (`packages/connectors/src/whatsapp-cloud-api.ts`) is the
first real adapter, separate from the development fixture. It registers in
the API and worker only when `ENABLE_WHATSAPP_CLOUD_API_CONNECTOR=true`;
otherwise production has no WhatsApp route (fail closed, never a fixture
fallback). Per-connection settings: `phoneNumberId` (required),
`whatsappBusinessAccountId`, `graphApiVersion`, optional
`webhookTimestampToleranceSeconds`. The resolved secret is a JSON bundle
`{accessToken, appSecret, verifyToken?}` so the webhook app secret and
verify token are per-connection, never global or fixture constants.

Implemented: text send through the canonical outbound path;
`whatsapp.message.send_text` / `send_template` / `send_media` typed provider
actions through the committed provider-action ledger; `X-Hub-Signature-256`
verification with the per-connection app secret; `hub.challenge` handshake;
inbound-message and delivery-receipt normalization; bounded error/rate-limit
mapping (`Retry-After` honoured); health and phone-number asset discovery.

Ordering: connect/rotate commit desired state (connection `PENDING`) after
authorization/approval, validate against Meta post-commit, then record
`CONNECTED`/`FAILED`. Asset refresh and health checks follow the same
commit-first rule. No provider call precedes authorization, approval or
commit on these paths.

Honest limits: contract tests use synthetic recorded-shape fixtures, not
captured production traffic; **staging certification with real Meta
credentials is still owed** and enabling the flag is not a production claim.
Meta has no send idempotency key (ledger claiming plus
`biz_opaque_callback_data` correlation only; an ambiguous-failure retry can
duplicate). Multi-event webhook fan-out is implemented (third increment,
parity with Instagram/Messenger): one delivery carrying several actionable
events persists one deduped delivery row per inbound message/status receipt
(hard bound 200); non-`messages` fields and unknown statuses are not
actionable and a verified delivery with none is acknowledged with zero
rows. Embedded Signup/OAuth, WABA webhook subscription management, template
lifecycle and media upload are not implemented and are not claimed in the
manifest.

### Implemented real adapters: Instagram Messaging + Messenger Platform

`instagram-messaging` and `messenger-platform`
(`packages/connectors/src/instagram-messaging.ts`,
`messenger-platform.ts`, shared core `meta-messaging.ts`) are the second
increment, separate from their development fixtures. Each registers in the
API and worker only when its flag is set
(`ENABLE_INSTAGRAM_MESSAGING_CONNECTOR` /
`ENABLE_MESSENGER_PLATFORM_CONNECTOR`); with both flags off, production
has no Instagram/Messenger route (fail closed, never a fixture fallback).
Per-connection settings: `instagramAccountId` (required, optional `pageId`)
or `pageId` (required), `graphApiVersion`, optional
`webhookTimestampToleranceSeconds`. The resolved secret is the same JSON
bundle shape as WhatsApp (`{accessToken, appSecret, verifyToken?}`) behind
a `secret://` reference only.

Implemented: text send through the canonical outbound path;
`instagram.message.send_text` / `send_attachment` and
`messenger.message.send_text` / `send_attachment` typed provider actions
(HTTPS attachment URLs; Messenger `messaging_type` `RESPONSE`/`UPDATE`)
through the committed provider-action ledger; `X-Hub-Signature-256`
verification with the per-connection app secret; `hub.challenge`
handshake; inbound-message/postback normalization and delivery receipts;
bounded error/rate-limit mapping (`Retry-After` honoured); health and
account/Page asset discovery. Connect/rotate/health follow the same
commit-first ordering as WhatsApp.

Multi-event webhook fan-out: one Meta delivery carrying several
actionable events persists one deduped delivery row per event (inbound
message, postback, one delivery receipt per delivered message id, hard
bound 200); the worker normalizes the envelope matching each claimed
row. Echoes and read watermarks (no message id for a canonical receipt)
are not actionable; a verified delivery with no actionable event is
acknowledged with zero rows instead of failing verification. WhatsApp
fan-out parity landed in the third increment (above).

Honest limits: contract tests use synthetic recorded-shape fixtures, not
captured production traffic; **staging certification with real Meta
credentials is still owed** and enabling a flag is not a production
claim. Meta has no send idempotency key (ledger claiming plus, for
Messenger, a `message.metadata` correlation hash only; an
ambiguous-failure retry can duplicate). Embedded Signup/OAuth, webhook
subscription management, media upload, message tags/conversation-window
policy beyond `RESPONSE`/`UPDATE`, and handover protocol are not
implemented and are not claimed in the manifests.

### Implemented real adapters: Email + Web Chat + generic API

`email`, `web-chat` and `api` (`packages/connectors/src/email.ts`,
`web-chat.ts`, `generic-api.ts`) are the third increment, separate from
their development fixtures. Each registers in the API and worker only when
its flag is set (`ENABLE_EMAIL_CONNECTOR` / `ENABLE_WEB_CHAT_CONNECTOR` /
`ENABLE_GENERIC_API_CONNECTOR`); with a flag off, production has no route
for that channel (fail closed, never a fixture fallback). All resolve a
per-connection JSON credential bundle behind a `secret://` reference only,
send through the canonical outbound path and typed provider actions
(`email.message.send`, `web_chat.message.send`, `api.message.send`) through
the committed provider-action ledger, and map failures to bounded errors
(`Retry-After` honoured); raw provider/callback detail never escapes.

Email is a generic HTTPS email-provider API shape — no SMTP/IMAP library
is bundled and no vendor is hard-coded: `POST {base}/v1/messages` with
Bearer auth and an idempotency-key hash, `GET {base}/v1/account` for
validate/health/discovery. The base origin is operator-controlled
(`EMAIL_PROVIDER_API_BASE_URL`, required with the flag, HTTPS only), never
a tenant setting. Per-connection settings: `fromAddress` (required),
`fromName`, `replyTo`, `defaultSubject`, optional
`webhookTimestampToleranceSeconds`; bundle `{apiKey, webhookSecret}`.
Text sends via the canonical path, text/HTML via the typed action (HTML
passed through as authored, not sanitized). Inbound mail arrives by
provider webhook (IMAP polling is not implemented): `t=<unix>,v1=<hex>`
HMAC signature with timestamp tolerance, single event or bounded
`{events: [...]}` batch fan-out, received → canonical inbound,
sent/delivered/read/failed/bounced/complained → delivery receipt.

Web Chat is the tenant's own website channel; there is no external
provider. Settings: `siteId`, `allowedOrigins` (exact HTTPS origins),
`sessionTtlSeconds`, `maxMessagesPerMinute`, `maxMessageLength`; bundle
`{sessionSigningSecret}`. Visitor sessions are short-lived HMAC-signed
tokens issued server-side (`issueWebChatSessionToken`); the signing secret
never reaches the browser. Inbound uses the existing webhook ingress
(`POST /v1/webhooks/web-chat/<connectionId>`, `x-web-chat-session` header,
exact Origin match, token/conversation binding, length/link/control-char
abuse controls and a per-conversation rate limit, uniform 401 on failure)
and normalizes into the canonical inbox. Outbound records a deterministic
polling delivery id through the committed ledger — honest limit: **no
realtime transport (websocket/SSE) and no widget/polling endpoint in this
increment**, only the connector contract behind them.

Generic API serves tenant systems with no named provider. Settings:
`callbackUrl` (public HTTPS only, no credentials, no private/loopback
literal hosts; DNS-rebinding egress policy remains a deploy-time
responsibility), optional `webhookTimestampToleranceSeconds`; bundle
`{apiKey, webhookSecret}`. Inbound signed webhooks (same `t=,v1=` HMAC
shape, batch fan-out) normalize message/receipt events; outbound POSTs the
signed, idempotency-keyed payload to the callback through the ledger.

Honest limits: contract tests use synthetic recorded-shape fixtures, not
captured production traffic; **staging certification is still owed** for
all three (chosen email vendor, a real tenant site/widget, a real tenant
callback system) and enabling a flag is not a production claim. Email
attachments, IMAP polling, Web Chat realtime/widget, and OAuth/token
lifecycle are not implemented and are not claimed in the manifests.

### Implemented real adapters: Shopify + WooCommerce

`shopify-public-app` and `woocommerce` (`packages/connectors/src/shopify.ts`,
`woocommerce.ts`, shared `commerce-common.ts`) are the fourth increment,
separate from their development fixtures. Each registers in the API and
worker only when its flag is set (`ENABLE_SHOPIFY_CONNECTOR` /
`ENABLE_WOOCOMMERCE_CONNECTOR`); with a flag off, production has no route
for that store (fail closed, never a fixture fallback). Definition seeds
are migration 0065.

Shopify settings: `shopDomain` (strict `*.myshopify.com` only — the
provider host is never tenant-chosen), optional `apiVersion` (default
2025-01) and `defaultCurrency`; bundle `{accessToken, webhookSecret}`
behind a `secret://` reference. WooCommerce settings: `storeUrl`
(SSRF-constrained public HTTPS, no credentials, no private/loopback
literal hosts; DNS-rebinding egress policy remains a deploy-time
responsibility) and optional `defaultCurrency`; bundle `{consumerKey,
consumerSecret, webhookSecret}`, HTTP Basic auth over HTTPS only.

Implemented for both: validate/health/asset discovery; webhook signature
verification (base64 HMAC-SHA256 of the raw body — Shopify
`X-Shopify-Hmac-Sha256` plus shop-domain match, WooCommerce
`X-WC-Webhook-Signature` plus source-origin match, unsigned pings
rejected); order/product/customer normalization into canonical
`commerce.sync_command`s (integer minor units, external-id identity,
dedupe key binding provider/entity/external id/data hash so unchanged
re-sync is an idempotent no-op; Shopify `app/uninstalled` →
`store.uninstalled`); bounded paged sync (one page per run across
products → orders → customers, incremental watermark in the cursor)
emitting the same canonical commands — adapters never write the
database, the worker records commands durably as deduped
`commerce.sync.command_received` outbox events for the canonical
commerce/CRM command path; typed provider actions through the committed
ledger (`commerce.order.confirm`/`modify`/`cancel`,
`commerce.fulfillment.create`/`tracking_update`,
`commerce.refund.issue` with the returns-queued input shape; Shopify
refund requires the mapped external payment id, WooCommerce tracking is
order meta `_platform_tracking_*` since core has no shipment entity, and
Shopify confirm verifies rather than mutating since Shopify has no
confirm transition); bounded error/rate-limit mapping (`Retry-After`
honoured, redirects refused, raw provider detail never escapes).

Honest limits: contract tests use synthetic recorded-shape fixtures, not
captured production traffic; **staging certification with a real Shopify
store/app and a real WooCommerce store is still owed** and enabling a
flag is not a production claim. Remaining: Shopify OAuth install/token
lifecycle + protected-customer-data approval + GraphQL/bulk operations,
WooCommerce REST-key provisioning, and webhook subscription management
for both. The domain-side command applier and the carrier/payment
adapters landed in the fifth increment (below).

### Commerce sync applier (fifth increment)

`CommerceSyncApplier` (worker) consumes the deduped
`commerce.sync.command_received` outbox events and applies them to the
canonical commerce/CRM tables, closing the increment-4 gap. Claims go
through `commerce.claim_sync_commands` with a durable ledger
(`commerce.sync_command_applications`, migration 0066): APPLIED and
DEAD_LETTER commands are never re-claimed, so unchanged re-sync is an
idempotent no-op; failures retry with capped backoff and dead-letter
after 8 attempts. Each apply is one tenant transaction (RLS) that
re-verifies the connection/provider, resolves the store binding
(`settings.storeId` tenant-verified, else the connection's STORE
provider mapping, else a store is created and bound — currency from
settings/command, never guessed), and upserts product/variants
(removed variants archived, inventory into a default location),
orders (lines replaced atomically, customer relinked when known) and
customers (external identity per connection, email identity linking,
contact points) with external-id mappings and a normalized-data hash.
`store.uninstalled` pauses the bound store. Audit + `commerce.sync.applied`
outbox evidence is written in the same transaction.

### Implemented real adapters: generic carrier + generic payment

`generic-carrier` and `generic-payment`
(`packages/connectors/src/carrier.ts`, `payment.ts`, shared
`generic-provider-common.ts`) are the fifth increment. Each registers
only when its flag is set (`ENABLE_CARRIER_CONNECTOR` /
`ENABLE_PAYMENT_CONNECTOR`, with operator-controlled
`CARRIER_PROVIDER_API_BASE_URL` / `PAYMENT_PROVIDER_API_BASE_URL`
required, HTTPS only); flag off = no route (fail closed). Definition
seeds are migration 0066. Both are generic HTTPS provider shapes — no
vendor hard-coded — with a `{apiKey, webhookSecret}` bundle behind a
`secret://` reference, hashed idempotency keys from the committed
provider-action ledger, signed webhooks (`t=,v1=` HMAC with timestamp
tolerance, bounded batch fan-out) and bounded error mapping
(`Retry-After` honoured, redirects refused).

Carrier typed actions: `shipping.rate.quote` and the shipping
domain's queued operations (`shipping.shipment.create_label` /
`request_pickup` / `cancel_shipment` / `reschedule_delivery` /
`update_delivery_address`; the domain now queues destination, service
code, packages, declared value and provider reference with each
action). Label results carry `externalShipmentId`/`trackingNumber`/
`trackingUrl`, which the worker applies to the canonical shipment.
Tracking webhooks normalize to `shipping.tracking_event`; the worker
applies them to the shipment matched through the connection's carrier
account (provider reference or tracking number) and records a deduped
`shipping.tracking.event_received` outbox event either way.

Payment typed actions: `payment.checkout.create` (hosted payment
link/session) and `payment.refund.issue`. **PCI boundary: hosted
checkout only — card data must never reach this platform.** Inputs are
strict schemas, any card-shaped key at any depth is rejected before a
provider call, and no settings/result/webhook field carries card data;
the customer pays on the provider's hosted page. Status webhooks
normalize to `payment.status_event`; the worker applies them to the
payment matched through `commerce.provider_mappings` (PAYMENT),
advancing order financial status, and records a deduped
`payment.status.event_received` outbox event either way.

Honest limits: contract tests use synthetic recorded-shape fixtures,
not captured production traffic; **staging certification with a real
carrier account and a real payment provider account is still owed**
for both, and enabling a flag is not a production claim. Remaining
across all adapters: OAuth/Embedded Signup token lifecycles, webhook
subscription management, and staging certification.

## Connection lifecycle

Connection list/connect/disconnect operations are tenant scoped.

Connect/disconnect are HIGH-risk idempotent commands requiring
`integrations.manage`, OPA authorization and digest-bound approval when policy
requires it.

Validate provider/configuration input before committing the desired canonical
connection state where appropriate. The transaction records only bounded
connection metadata, opaque secret reference, audit and outbox evidence.

Credential rotation accepts a replacement opaque reference/key version, validates
it according to connector capability, atomically updates canonical desired state
and safely revokes the old reference only when no active connection still needs
it. Rotation is CRITICAL/approval-aware.

## Webhook lifecycle

Webhook registration/unregistration follows a desired-state/post-commit model.

The protected API records the desired subscription, tenant, callback metadata,
audit and outbox/provider-action intent. A worker invokes the connector only after
commit.

Inbound provider webhook flow:

```text
provider
 -> bounded request endpoint
 -> verify signature/timestamp/replay where applicable
 -> resolve account/connection/tenant
 -> persist sanitized delivery
 -> dedupe
 -> acknowledge promptly
 -> async normalize/process
 -> canonical domain command/event
```

Provider delivery duplicates become idempotent no-ops.

## Sync / reconciliation lifecycle

Sync requests are idempotent, tenant/OPA-authorized commands. They create durable
sync state plus audit/outbox evidence in the request transaction.

The worker/Temporal activity:

- claims one leased run safely;
- resolves tenant/connection/secret after commit;
- invokes the typed connector;
- persists bounded cursor/progress/result in a new transaction;
- applies capped retry/backoff;
- honors bounded provider retry-after/rate limits;
- records terminal dead-letter evidence when exhausted/non-retryable.

An abandoned worker lease can be reclaimed safely. No connector receives a
business database transaction.

## Provider-action lifecycle

The API/domain accepts only typed actions explicitly allowed by the selected
connector capability.

A transaction records the typed desired action, idempotency/audit/outbox evidence
and returns queued/pending state. A worker/Temporal activity invokes the connector
post-commit and persists a bounded normalized result/error in a new transaction.

The provider action boundary must not accept arbitrary URLs or executable
provider payloads.

Failures are normalized to bounded error codes/classes such as retryable,
non-retryable/business-invalid, auth/configuration or rate-limited. Raw provider
exceptions/responses are not stored in dead letters/logs unless explicitly
sanitized and bounded.

## Development fixtures currently provided

The repository provides opt-in disposable-preview/test fixtures for:

- Web Chat;
- generic API;
- Email;
- Meta Embedded Signup/account discovery;
- WhatsApp Cloud API;
- Instagram Messaging;
- Messenger Platform;
- Shopify Public App;
- WooCommerce.

They are contract emulators only. They make no real provider network calls and
must never register when `APP_ENV=production`. Registration additionally requires
explicit development fixture enablement. `APP_ENV` is required with no default
in the API and worker, config validation refuses fixtures in production, and a
boot-time assertion fails startup if a production registry contains any
`development-*` connector.

The messaging fixtures model deterministic signatures, normalized inbound and
delivery events, and provider-message IDs for idempotent retries.

The Meta fixture models deterministic Business/WABA/phone/Page/Instagram assets
without pretending to implement the real OAuth/Embedded Signup browser exchange.

The Shopify fixture models the public-app contract boundary, configurable API
version setting, Shopify-shaped HMAC, provider identity, assets,
reconciliation/webhook subscription and development-only typed actions. The
real flag-gated adapter is described above; the fixture remains dev-only.

The WooCommerce fixture similarly models signatures, store discovery, sync,
subscription, reconciliation and typed action boundaries. The real
flag-gated adapter is described above; the fixture remains dev-only.

## Production adapter requirements

Real adapters are required for every provider claimed in the production launch.
Implemented so far: WhatsApp Cloud API, Instagram Messaging, Messenger
Platform, Email, Web Chat, generic API, Shopify, WooCommerce, generic
carrier and generic payment, plus the commerce sync applier (above;
staging certification with real credentials/systems owed for all of
them). Still missing: the OAuth/Embedded Signup token lifecycle for
all of them and webhook subscription management.
They should be implemented incrementally once the canonical dependent domain is
stable, then verified together in the Production Connector Closure gate.

Priority launch families:

1. Shopify;
2. WooCommerce;
3. WhatsApp Cloud API;
4. Instagram Messaging;
5. Messenger Platform;
6. Email;
7. Web Chat/generic API ingress;
8. launch shipping carrier adapters;
9. payment provider adapters;
10. generic REST/webhook adapter.

### Shopify production adapter

Applicable requirements:

- public-app-compatible OAuth/auth flow;
- minimal scopes;
- configurable/versioned GraphQL Admin API version;
- token/secret lifecycle;
- webhook verification/subscriptions;
- products/variants/inventory/customer/order/fulfillment normalization;
- pagination and bulk/backfill strategy;
- incremental sync/reconciliation;
- uninstall handling;
- protected customer data awareness;
- typed outbound commerce actions required by platform scope;
- error/rate-limit/retry mapping;
- health/diagnostics.

### Meta production adapters

Applicable requirements across Embedded Signup, WhatsApp, Instagram and Messenger:

- real auth/Embedded Signup exchange and token lifecycle;
- asset discovery/selection;
- webhook subscription/verification;
- inbound message normalization;
- outbound typed message actions;
- template lifecycle for WhatsApp where required;
- media;
- interactive reply normalization;
- status receipts;
- conversation-window/platform-rule state where applicable;
- handover/human-control behavior;
- consent/suppression integration;
- provider error/rate-limit/health mapping.

### Shipping production adapters

Carrier adapters own:

- provider-native auth;
- city/district/location IDs/mappings;
- create shipment/label;
- pickup/reschedule/address-update/cancel actions as supported;
- tracking/event normalization;
- provider reference IDs/URLs;
- errors/rate limits/retry-after;
- health/reconciliation where supported.

Canonical Shipping owns the normalized location/address/zone/shipment/tracking
model. Provider-native location IDs stay in carrier mapping data rather than
customer/order addresses.

### Payment production adapters

Payment connectors own provider-native authorization/capture/refund/status
operations required by commercial decisions. Canonical Commerce/Refund/Billing
owns business state and approval decisions.

Financial provider calls are always post-commit and approval-aware where policy
requires.

## Production closure gate

A provider may be marked production ready only when:

- the real network adapter exists;
- production configuration cannot route to a development fixture;
- applicable auth/token lifecycle works;
- provider assets/webhooks/sync/reconcile/actions are implemented as required;
- recorded/synthetic provider contract tests pass;
- retry/rate-limit/error mapping is bounded/tested;
- secrets never enter ordinary domain/audit/log payloads;
- provider calls occur post-commit;
- idempotency/duplicate behavior is proven;
- credential/certification/provider-review prerequisites are documented;
- operational health/diagnostics exist;
- no release-critical route uses fake success.

Live credentials are not required in ordinary CI and must never be committed.
Provider certification/external approval may remain an external release blocker,
but missing adapter code is not allowed to be hidden behind the word "fixture."
