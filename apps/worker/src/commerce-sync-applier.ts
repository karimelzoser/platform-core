import { createHash } from 'node:crypto';
import { commerceSyncCommandSchema, type CommerceSyncCommand } from '@platform/connectors';
import {
  sql,
  withTenantTransaction,
  type PlatformDatabase,
  type PlatformTransaction,
} from '@platform/database';
import { z } from 'zod';

/**
 * Commerce sync applier (connector increment 5): consumes the deduped
 * `commerce.sync.command_received` outbox events recorded by the
 * Shopify/WooCommerce adapters (increment 4) and applies them to the
 * canonical commerce/CRM tables. This closes the increment-4 gap where
 * commands were recorded but not applied.
 *
 * Guarantees:
 * - Claim/lease through `commerce.claim_sync_commands` (migration 0066)
 *   with a durable application ledger: APPLIED/DEAD_LETTER commands are
 *   never re-claimed, so unchanged re-sync is an idempotent no-op.
 * - Every apply runs in one tenant transaction (RLS context set), so a
 *   command can only ever write its own tenant's rows; the connection,
 *   store binding and provider are re-verified inside that transaction.
 * - Store binding: `settings.storeId` when configured (tenant-verified),
 *   else the store bound to the connection in
 *   `commerce.provider_mappings` (STORE), else a store is created and
 *   bound (currency from settings/command — never guessed; a command
 *   with no known currency fails retryably until `defaultCurrency` or
 *   `storeId` is configured).
 * - External-id mapping for product/variant/order (provider_mappings)
 *   and customer (crm.external_identities, account_ref = connection id);
 *   the normalized-data hash is stored on the mapping for change
 *   detection. Order lines are replaced atomically; variants absent
 *   from a product payload are archived, not deleted.
 * - Failures are bounded codes with capped exponential backoff and a
 *   dead-letter record after 8 attempts (or immediately when
 *   non-retryable). Raw provider payloads never reach this path — only
 *   the canonical command shape is parsed.
 */

const maximumApplyAttempts = 8;

const claimedCommandSchema = z.object({
  connectionId: z.guid(),
  command: commerceSyncCommandSchema,
});

interface ClaimedSyncCommand {
  application_id: string;
  outbox_event_id: string;
  tenant_id: string;
  dedupe_key: string;
  data: Record<string, unknown>;
  attempts: number;
}

export class CommerceSyncApplyError extends Error {
  public constructor(
    public readonly code: string,
    public readonly retryable: boolean,
  ) {
    super(code);
    this.name = 'CommerceSyncApplyError';
  }
}

/** Stable hash of the normalized command data (change detection). */
export function commerceSyncDataHash(command: CommerceSyncCommand): string {
  return createHash('sha256').update(JSON.stringify(command.data)).digest('hex');
}

/** E.164 only; anything else is not a canonical phone contact point. */
export function normalizeE164Phone(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const compact = value.replace(/[\s()-]/gu, '');
  return /^\+[1-9][0-9]{6,14}$/u.test(compact) ? compact : undefined;
}

/** total = subtotal - discount + tax + shipping (provider convention). */
export function deriveOrderSubtotalMinor(data: {
  totalMinor: number;
  discountMinor: number;
  taxMinor: number;
  shippingMinor: number;
}): number {
  return Math.max(0, data.totalMinor + data.discountMinor - data.taxMinor - data.shippingMinor);
}

const connectorKeyByProvider: Record<CommerceSyncCommand['provider'], string> = {
  shopify: 'shopify-public-app',
  woocommerce: 'woocommerce',
};

interface ConnectionRoute {
  connectorKey: string;
  settings: Record<string, unknown>;
}

export class CommerceSyncApplier {
  public constructor(
    private readonly database: PlatformDatabase,
    private readonly workerId: string,
  ) {}

  public async processBatch(batchSize = 25): Promise<number> {
    const claimed = await sql<ClaimedSyncCommand>`
      select * from commerce.claim_sync_commands(${this.workerId}, ${batchSize}, 120)
    `.execute(this.database);
    for (const row of claimed.rows) {
      try {
        await this.apply(row);
      } catch (error) {
        await this.recordFailure(row, error);
      }
    }
    return claimed.rows.length;
  }

  private async apply(row: ClaimedSyncCommand): Promise<void> {
    const parsed = claimedCommandSchema.safeParse(row.data);
    if (!parsed.success) {
      throw new CommerceSyncApplyError('COMMERCE_SYNC_COMMAND_INVALID', false);
    }
    const { connectionId, command } = parsed.data;
    const dataHash = commerceSyncDataHash(command);

    await withTenantTransaction(
      this.database,
      {
        tenantId: row.tenant_id,
        actorId: null,
        subject: 'worker:commerce-sync-applier',
        requestId: row.application_id,
      },
      async (transaction) => {
        const lease = await sql<{ id: string }>`
          select id from commerce.sync_command_applications
          where id = ${row.application_id}::uuid
            and state = 'PROCESSING' and claimed_by = ${this.workerId}
          for update`.execute(transaction);
        if (!lease.rows[0]) return;

        // Serialize applies per connection so store provisioning and
        // mapping upserts cannot race across worker replicas.
        await sql`select pg_advisory_xact_lock(hashtext(${`commerce-sync:${row.tenant_id}:${connectionId}`}))`.execute(
          transaction,
        );
        const route = await this.resolveConnection(transaction, connectionId, command);
        const storeId = await this.resolveStore(
          transaction,
          row.tenant_id,
          connectionId,
          route,
          command,
        );

        let canonicalId: string;
        switch (command.command) {
          case 'product.upsert':
            canonicalId = await this.applyProduct(
              transaction,
              row.tenant_id,
              connectionId,
              storeId,
              route,
              command,
              dataHash,
            );
            break;
          case 'order.upsert':
            canonicalId = await this.applyOrder(
              transaction,
              row.tenant_id,
              connectionId,
              storeId,
              command,
              dataHash,
            );
            break;
          case 'customer.upsert':
            canonicalId = await this.applyCustomer(
              transaction,
              row.tenant_id,
              connectionId,
              storeId,
              command,
            );
            break;
          case 'store.uninstalled':
            canonicalId = await this.applyStoreUninstalled(
              transaction,
              row.tenant_id,
              connectionId,
              storeId,
            );
            break;
        }

        await sql`
          update commerce.sync_command_applications
          set state = 'APPLIED', store_id = ${storeId}::uuid,
              canonical_id = ${canonicalId}::uuid, data_hash = ${dataHash},
              applied_at = now(), claimed_by = null, claimed_at = null,
              last_error = null, updated_at = now()
          where id = ${row.application_id}::uuid`.execute(transaction);
        await sql`
          insert into platform.audit_log (
            tenant_id, actor_type, action, resource_type, resource_id,
            request_id, correlation_id, metadata
          ) values (
            ${row.tenant_id}::uuid, 'INTEGRATION', 'commerce.sync.applied',
            ${`commerce.${command.command.split('.')[0] ?? 'store'}`}, ${canonicalId},
            ${row.application_id}, ${row.outbox_event_id},
            ${JSON.stringify({
              provider: command.provider,
              command: command.command,
              externalId: command.externalId,
              connectionId,
              storeId,
              dataHash,
            })}::jsonb
          )`.execute(transaction);
        await sql`
          insert into platform.outbox_events (
            tenant_id, event_type, source, correlation_id, causation_id,
            actor_type, resource_type, resource_id, data, dedupe_key
          ) values (
            ${row.tenant_id}::uuid, 'commerce.sync.applied',
            'commerce-sync-applier', ${row.application_id}, ${row.outbox_event_id},
            'INTEGRATION',
            ${`commerce.${command.command.split('.')[0] ?? 'store'}`}, ${canonicalId},
            ${JSON.stringify({
              provider: command.provider,
              command: command.command,
              externalId: command.externalId,
              connectionId,
              storeId,
              canonicalId,
            })}::jsonb,
            ${`commerce-sync-applied:${row.application_id}`}
          ) on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
          transaction,
        );
      },
    );
  }

  private async resolveConnection(
    transaction: PlatformTransaction,
    connectionId: string,
    command: CommerceSyncCommand,
  ): Promise<ConnectionRoute> {
    const result = await sql<{ connector_key: string; settings: Record<string, unknown> }>`
      select connector_key, settings from integrations.connections
      where id = ${connectionId}::uuid
      for share`.execute(transaction);
    const connection = result.rows[0];
    if (!connection) {
      throw new CommerceSyncApplyError('COMMERCE_SYNC_CONNECTION_NOT_FOUND', false);
    }
    if (connection.connector_key !== connectorKeyByProvider[command.provider]) {
      throw new CommerceSyncApplyError('COMMERCE_SYNC_PROVIDER_MISMATCH', false);
    }
    return { connectorKey: connection.connector_key, settings: connection.settings };
  }

  private async resolveStore(
    transaction: PlatformTransaction,
    tenantId: string,
    connectionId: string,
    route: ConnectionRoute,
    command: CommerceSyncCommand,
  ): Promise<string> {
    const bound = await sql<{ store_id: string }>`
      select store_id from commerce.provider_mappings
      where connection_id = ${connectionId}::uuid and entity_type = 'STORE'
        and state = 'ACTIVE'
      for update`.execute(transaction);
    const boundStoreId = bound.rows[0]?.store_id;

    const configuredStoreId =
      typeof route.settings.storeId === 'string' ? route.settings.storeId : undefined;
    if (configuredStoreId) {
      if (boundStoreId && boundStoreId !== configuredStoreId) {
        throw new CommerceSyncApplyError('COMMERCE_SYNC_STORE_BINDING_CONFLICT', false);
      }
      const store = await sql<{ id: string }>`
        select id from commerce.stores
        where id = ${configuredStoreId}::uuid and status <> 'ARCHIVED'
        for share`.execute(transaction);
      if (!store.rows[0]) {
        throw new CommerceSyncApplyError('COMMERCE_SYNC_STORE_NOT_FOUND', false);
      }
      if (!boundStoreId) {
        await this.bindStore(
          transaction,
          tenantId,
          connectionId,
          configuredStoreId,
          route,
          command,
        );
      }
      return configuredStoreId;
    }
    if (boundStoreId) return boundStoreId;

    const currency = this.commandCurrency(route, command);
    if (!currency) {
      // Never guess a store currency; retry until the operator sets
      // defaultCurrency/storeId or a currency-bearing command arrives.
      throw new CommerceSyncApplyError('COMMERCE_SYNC_STORE_CURRENCY_UNKNOWN', true);
    }
    const externalStoreId = this.externalStoreId(route, command);
    const created = await sql<{ id: string }>`
      insert into commerce.stores (tenant_id, name, default_currency, metadata)
      values (
        ${tenantId}::uuid, ${externalStoreId.slice(0, 300)}, ${currency},
        ${JSON.stringify({ provider: command.provider, connectionId, provisionedBy: 'commerce-sync-applier' })}::jsonb
      )
      on conflict (tenant_id, lower(name)) where status <> 'ARCHIVED' do nothing
      returning id`.execute(transaction);
    let storeId = created.rows[0]?.id;
    if (!storeId) {
      const existing = await sql<{ id: string }>`
        select id from commerce.stores
        where lower(name) = lower(${externalStoreId.slice(0, 300)}) and status <> 'ARCHIVED'
        for update`.execute(transaction);
      storeId = existing.rows[0]?.id;
    }
    if (!storeId) throw new CommerceSyncApplyError('COMMERCE_SYNC_STORE_PROVISION_FAILED', true);
    await this.bindStore(transaction, tenantId, connectionId, storeId, route, command);
    return storeId;
  }

  private externalStoreId(route: ConnectionRoute, command: CommerceSyncCommand): string {
    if (command.provider === 'shopify' && typeof route.settings.shopDomain === 'string') {
      return route.settings.shopDomain;
    }
    if (command.provider === 'woocommerce' && typeof route.settings.storeUrl === 'string') {
      try {
        return new URL(route.settings.storeUrl).hostname;
      } catch {
        return route.settings.storeUrl;
      }
    }
    return `${command.provider}-store`;
  }

  private commandCurrency(
    route: ConnectionRoute,
    command: CommerceSyncCommand,
  ): string | undefined {
    if (typeof route.settings.defaultCurrency === 'string') return route.settings.defaultCurrency;
    if (command.command === 'order.upsert') return command.data.currency;
    if (command.command === 'product.upsert') {
      return command.data.variants.find((variant) => variant.currency)?.currency;
    }
    return undefined;
  }

  private async bindStore(
    transaction: PlatformTransaction,
    tenantId: string,
    connectionId: string,
    storeId: string,
    route: ConnectionRoute,
    command: CommerceSyncCommand,
  ): Promise<void> {
    await sql`
      insert into commerce.provider_mappings (
        tenant_id, store_id, connection_id, entity_type, canonical_id, external_id, metadata
      ) values (
        ${tenantId}::uuid, ${storeId}::uuid, ${connectionId}::uuid, 'STORE',
        ${storeId}::uuid, ${this.externalStoreId(route, command)},
        ${JSON.stringify({ provider: command.provider })}::jsonb
      )
      on conflict (tenant_id, connection_id, entity_type, external_id) do update
      set store_id = excluded.store_id, canonical_id = excluded.canonical_id,
          state = 'ACTIVE', updated_at = now()`.execute(transaction);
  }

  private async mappedCanonicalId(
    transaction: PlatformTransaction,
    connectionId: string,
    entityType: 'PRODUCT' | 'VARIANT' | 'ORDER',
    externalId: string,
  ): Promise<string | undefined> {
    const result = await sql<{ canonical_id: string }>`
      select canonical_id from commerce.provider_mappings
      where connection_id = ${connectionId}::uuid and entity_type = ${entityType}
        and external_id = ${externalId}
      for update`.execute(transaction);
    return result.rows[0]?.canonical_id;
  }

  private async upsertMapping(
    transaction: PlatformTransaction,
    input: {
      tenantId: string;
      storeId: string;
      connectionId: string;
      entityType: 'PRODUCT' | 'VARIANT' | 'ORDER';
      canonicalId: string;
      externalId: string;
      externalParentId?: string;
      dataHash: string;
    },
  ): Promise<void> {
    await sql`
      insert into commerce.provider_mappings (
        tenant_id, store_id, connection_id, entity_type, canonical_id,
        external_id, external_parent_id, metadata
      ) values (
        ${input.tenantId}::uuid, ${input.storeId}::uuid, ${input.connectionId}::uuid,
        ${input.entityType}, ${input.canonicalId}::uuid, ${input.externalId},
        ${input.externalParentId ?? null},
        ${JSON.stringify({ dataHash: input.dataHash })}::jsonb
      )
      on conflict (tenant_id, connection_id, entity_type, external_id) do update
      set store_id = excluded.store_id, canonical_id = excluded.canonical_id,
          external_parent_id = excluded.external_parent_id, state = 'ACTIVE',
          metadata = excluded.metadata, updated_at = now()`.execute(transaction);
  }

  private async applyProduct(
    transaction: PlatformTransaction,
    tenantId: string,
    connectionId: string,
    storeId: string,
    route: ConnectionRoute,
    command: Extract<CommerceSyncCommand, { command: 'product.upsert' }>,
    dataHash: string,
  ): Promise<string> {
    const { data } = command;
    let productId = await this.mappedCanonicalId(
      transaction,
      connectionId,
      'PRODUCT',
      command.externalId,
    );
    if (productId) {
      await sql`
        update commerce.products
        set title = ${data.title}, vendor = ${data.vendor ?? null},
            product_type = ${data.productType ?? null}, status = ${data.status},
            metadata = metadata || ${JSON.stringify({ provider: command.provider, externalId: command.externalId })}::jsonb,
            updated_at = now()
        where id = ${productId}::uuid and store_id = ${storeId}::uuid`.execute(transaction);
    } else {
      const inserted = await sql<{ id: string }>`
        insert into commerce.products (
          tenant_id, store_id, title, vendor, product_type, status, metadata
        ) values (
          ${tenantId}::uuid, ${storeId}::uuid, ${data.title}, ${data.vendor ?? null},
          ${data.productType ?? null}, ${data.status},
          ${JSON.stringify({ provider: command.provider, externalId: command.externalId })}::jsonb
        ) returning id`.execute(transaction);
      productId = inserted.rows[0]?.id;
      if (!productId) throw new CommerceSyncApplyError('COMMERCE_SYNC_PRODUCT_WRITE_FAILED', true);
    }
    await this.upsertMapping(transaction, {
      tenantId,
      storeId,
      connectionId,
      entityType: 'PRODUCT',
      canonicalId: productId,
      externalId: command.externalId,
      dataHash,
    });

    const store = await sql<{ default_currency: string }>`
      select default_currency from commerce.stores where id = ${storeId}::uuid`.execute(
      transaction,
    );
    const fallbackCurrency =
      (typeof route.settings.defaultCurrency === 'string'
        ? route.settings.defaultCurrency
        : undefined) ?? store.rows[0]?.default_currency;

    const seenVariantExternalIds: string[] = [];
    for (const variant of data.variants) {
      seenVariantExternalIds.push(variant.externalId);
      let variantId = await this.mappedCanonicalId(
        transaction,
        connectionId,
        'VARIANT',
        variant.externalId,
      );
      // SKU is unique per store; a conflicting SKU owned by another
      // variant is dropped (recorded) rather than failing the sync.
      let sku: string | null = variant.sku ?? null;
      if (sku) {
        const conflict = await sql<{ id: string }>`
          select id from commerce.variants
          where store_id = ${storeId}::uuid and sku = ${sku} and status <> 'ARCHIVED'
            and (${variantId ?? null}::uuid is null or id <> ${variantId ?? null}::uuid)
          limit 1`.execute(transaction);
        if (conflict.rows[0]) sku = null;
      }
      const currency = variant.currency ?? fallbackCurrency;
      if (!currency)
        throw new CommerceSyncApplyError('COMMERCE_SYNC_VARIANT_CURRENCY_UNKNOWN', true);
      const metadata = {
        provider: command.provider,
        externalId: variant.externalId,
        ...(variant.sku && !sku ? { skuConflict: variant.sku } : {}),
      };
      if (variantId) {
        await sql`
          update commerce.variants
          set product_id = ${productId}::uuid, title = ${variant.title}, sku = ${sku},
              status = 'ACTIVE', price_minor = ${variant.priceMinor}, currency = ${currency},
              metadata = metadata || ${JSON.stringify(metadata)}::jsonb, updated_at = now()
          where id = ${variantId}::uuid and store_id = ${storeId}::uuid`.execute(transaction);
      } else {
        const inserted = await sql<{ id: string }>`
          insert into commerce.variants (
            tenant_id, store_id, product_id, title, sku, price_minor, currency, metadata
          ) values (
            ${tenantId}::uuid, ${storeId}::uuid, ${productId}::uuid, ${variant.title},
            ${sku}, ${variant.priceMinor}, ${currency}, ${JSON.stringify(metadata)}::jsonb
          ) returning id`.execute(transaction);
        variantId = inserted.rows[0]?.id;
        if (!variantId)
          throw new CommerceSyncApplyError('COMMERCE_SYNC_VARIANT_WRITE_FAILED', true);
      }
      await this.upsertMapping(transaction, {
        tenantId,
        storeId,
        connectionId,
        entityType: 'VARIANT',
        canonicalId: variantId,
        externalId: variant.externalId,
        externalParentId: command.externalId,
        dataHash,
      });
      if (variant.inventoryQuantity !== undefined) {
        await this.applyInventory(
          transaction,
          tenantId,
          storeId,
          variantId,
          Math.max(0, variant.inventoryQuantity),
        );
      }
    }

    // Variants removed upstream are archived (never deleted).
    await sql`
      update commerce.variants as variant
      set status = 'ARCHIVED', updated_at = now()
      from commerce.provider_mappings as mapping
      where mapping.connection_id = ${connectionId}::uuid
        and mapping.entity_type = 'VARIANT'
        and mapping.external_parent_id = ${command.externalId}
        and mapping.canonical_id = variant.id
        and variant.store_id = ${storeId}::uuid
        and variant.status <> 'ARCHIVED'
        and not (mapping.external_id = any(${seenVariantExternalIds}::text[]))`.execute(
      transaction,
    );
    await sql`
      update commerce.provider_mappings
      set state = 'REMOVED', updated_at = now()
      where connection_id = ${connectionId}::uuid and entity_type = 'VARIANT'
        and external_parent_id = ${command.externalId}
        and not (external_id = any(${seenVariantExternalIds}::text[]))`.execute(transaction);
    return productId;
  }

  private async applyInventory(
    transaction: PlatformTransaction,
    tenantId: string,
    storeId: string,
    variantId: string,
    onHand: number,
  ): Promise<void> {
    const existing = await sql<{ id: string }>`
      select id from commerce.inventory_locations
      where store_id = ${storeId}::uuid and name = 'Default' and status = 'ACTIVE'
      order by created_at limit 1`.execute(transaction);
    let locationId = existing.rows[0]?.id;
    if (!locationId) {
      const location = await sql<{ id: string }>`
        insert into commerce.inventory_locations (tenant_id, store_id, name, metadata)
        values (
          ${tenantId}::uuid, ${storeId}::uuid, 'Default',
          ${JSON.stringify({ provisionedBy: 'commerce-sync-applier' })}::jsonb
        )
        returning id`.execute(transaction);
      locationId = location.rows[0]?.id;
    }
    if (!locationId) return;
    await sql`
      insert into commerce.inventory_levels (
        tenant_id, store_id, location_id, variant_id, on_hand, metadata
      ) values (
        ${tenantId}::uuid, ${storeId}::uuid, ${locationId}::uuid, ${variantId}::uuid,
        ${onHand}, ${JSON.stringify({ source: 'commerce-sync' })}::jsonb
      )
      on conflict (tenant_id, location_id, variant_id) do update
      set on_hand = excluded.on_hand, metadata = excluded.metadata, updated_at = now()`.execute(
      transaction,
    );
  }

  private async applyCustomer(
    transaction: PlatformTransaction,
    tenantId: string,
    connectionId: string,
    storeId: string,
    command: Extract<CommerceSyncCommand, { command: 'customer.upsert' }>,
  ): Promise<string> {
    const { data } = command;
    const displayName =
      data.displayName ??
      ([data.firstName, data.lastName].filter(Boolean).join(' ') || data.email || undefined);
    const existing = await sql<{ customer_id: string }>`
      select customer_id from crm.external_identities
      where provider = ${command.provider} and account_ref = ${connectionId}
        and external_id = ${command.externalId} and state = 'ACTIVE'
      for update`.execute(transaction);
    let customerId = existing.rows[0]?.customer_id;

    if (!customerId && data.email) {
      // Link to the canonical customer already claiming this email
      // instead of creating a duplicate identity.
      const byEmail = await sql<{ customer_id: string }>`
        select customer_id from crm.identity_keys
        where key_type = 'EMAIL' and key_value = ${data.email.toLowerCase()}
          and state = 'ACTIVE'
        limit 1`.execute(transaction);
      customerId = byEmail.rows[0]?.customer_id;
    }

    if (customerId) {
      await sql`
        update crm.customers
        set display_name = coalesce(${displayName ?? null}, display_name),
            first_name = coalesce(${data.firstName ?? null}, first_name),
            last_name = coalesce(${data.lastName ?? null}, last_name),
            updated_at = now()
        where id = ${customerId}::uuid and status = 'ACTIVE'`.execute(transaction);
    } else {
      const inserted = await sql<{ id: string }>`
        insert into crm.customers (
          tenant_id, display_name, first_name, last_name, source, metadata
        ) values (
          ${tenantId}::uuid, ${displayName ?? null}, ${data.firstName ?? null},
          ${data.lastName ?? null}, ${command.provider},
          ${JSON.stringify({ externalId: command.externalId, connectionId })}::jsonb
        ) returning id`.execute(transaction);
      customerId = inserted.rows[0]?.id;
      if (!customerId)
        throw new CommerceSyncApplyError('COMMERCE_SYNC_CUSTOMER_WRITE_FAILED', true);
    }

    await sql`
      insert into crm.external_identities (
        tenant_id, customer_id, provider, account_ref, external_id, metadata
      ) values (
        ${tenantId}::uuid, ${customerId}::uuid, ${command.provider}, ${connectionId},
        ${command.externalId}, ${JSON.stringify({ storeId })}::jsonb
      )
      on conflict (tenant_id, provider, account_ref, external_id) where state = 'ACTIVE'
      do update set last_seen_at = now(), updated_at = now()`.execute(transaction);

    const email = data.email?.toLowerCase();
    const phone = normalizeE164Phone(data.phone);
    for (const contact of [
      ...(email ? [{ channel: 'EMAIL', value: email }] : []),
      ...(phone ? [{ channel: 'PHONE', value: phone }] : []),
    ]) {
      await sql`
        insert into crm.contact_points (
          tenant_id, customer_id, channel, value_original, normalized_value,
          is_primary, source, metadata
        ) values (
          ${tenantId}::uuid, ${customerId}::uuid, ${contact.channel}, ${contact.value},
          ${contact.value},
          not exists (
            select 1 from crm.contact_points
            where customer_id = ${customerId}::uuid and channel = ${contact.channel}
              and is_primary and status = 'ACTIVE'
          ),
          ${command.provider}, ${JSON.stringify({ connectionId })}::jsonb
        )
        on conflict (tenant_id, customer_id, channel, normalized_value)
        do update set status = 'ACTIVE', updated_at = now()`.execute(transaction);
      await sql`
        insert into crm.identity_keys (
          tenant_id, customer_id, key_type, key_value, confidence, source, metadata
        ) values (
          ${tenantId}::uuid, ${customerId}::uuid, ${contact.channel}, ${contact.value},
          80, ${command.provider}, ${JSON.stringify({ connectionId })}::jsonb
        )
        on conflict (tenant_id, key_type, key_value) where state = 'ACTIVE' do nothing`.execute(
        transaction,
      );
    }

    // Relink orders that arrived before this customer was known.
    await sql`
      update commerce.orders
      set customer_id = ${customerId}::uuid, updated_at = now()
      where store_id = ${storeId}::uuid and customer_id is null
        and metadata ->> 'customerExternalId' = ${command.externalId}`.execute(transaction);
    return customerId;
  }

  private async applyOrder(
    transaction: PlatformTransaction,
    tenantId: string,
    connectionId: string,
    storeId: string,
    command: Extract<CommerceSyncCommand, { command: 'order.upsert' }>,
    dataHash: string,
  ): Promise<string> {
    const { data } = command;
    let customerId: string | null = null;
    if (data.customerExternalId) {
      const customer = await sql<{ customer_id: string }>`
        select customer_id from crm.external_identities
        where provider = ${command.provider} and account_ref = ${connectionId}
          and external_id = ${data.customerExternalId} and state = 'ACTIVE'
        limit 1`.execute(transaction);
      customerId = customer.rows[0]?.customer_id ?? null;
    }
    const metadata = {
      provider: command.provider,
      externalId: command.externalId,
      ...(data.customerExternalId ? { customerExternalId: data.customerExternalId } : {}),
    };
    const subtotalMinor = deriveOrderSubtotalMinor(data);
    const terminalAt = command.updatedAt ?? new Date().toISOString();

    let orderId = await this.mappedCanonicalId(
      transaction,
      connectionId,
      'ORDER',
      command.externalId,
    );
    if (!orderId) {
      // Same store + order number from another connection/manual entry:
      // adopt it rather than violating the unique order number.
      const byNumber = await sql<{ id: string }>`
        select id from commerce.orders
        where store_id = ${storeId}::uuid and order_number = ${data.orderNumber}
        for update`.execute(transaction);
      orderId = byNumber.rows[0]?.id;
    }
    if (orderId) {
      await sql`
        update commerce.orders
        set customer_id = coalesce(${customerId}::uuid, customer_id),
            order_number = ${data.orderNumber}, status = ${data.status},
            financial_status = ${data.financialStatus},
            fulfillment_status = ${data.fulfillmentStatus},
            currency = ${data.currency}, subtotal_minor = ${subtotalMinor},
            discount_minor = ${data.discountMinor}, tax_minor = ${data.taxMinor},
            shipping_minor = ${data.shippingMinor}, total_minor = ${data.totalMinor},
            source = ${command.provider},
            placed_at = coalesce(${data.placedAt ?? null}::timestamptz, placed_at),
            cancelled_at = case when ${data.status} = 'CANCELLED'
              then coalesce(cancelled_at, ${terminalAt}::timestamptz) else cancelled_at end,
            closed_at = case when ${data.status} = 'CLOSED'
              then coalesce(closed_at, ${terminalAt}::timestamptz) else closed_at end,
            metadata = metadata || ${JSON.stringify(metadata)}::jsonb,
            updated_at = now()
        where id = ${orderId}::uuid and store_id = ${storeId}::uuid`.execute(transaction);
    } else {
      const inserted = await sql<{ id: string }>`
        insert into commerce.orders (
          tenant_id, store_id, customer_id, order_number, status, financial_status,
          fulfillment_status, currency, subtotal_minor, discount_minor, tax_minor,
          shipping_minor, total_minor, source, placed_at, cancelled_at, closed_at, metadata
        ) values (
          ${tenantId}::uuid, ${storeId}::uuid, ${customerId}::uuid, ${data.orderNumber},
          ${data.status}, ${data.financialStatus}, ${data.fulfillmentStatus}, ${data.currency},
          ${subtotalMinor}, ${data.discountMinor}, ${data.taxMinor}, ${data.shippingMinor},
          ${data.totalMinor}, ${command.provider}, ${data.placedAt ?? null}::timestamptz,
          ${data.status === 'CANCELLED' ? terminalAt : null}::timestamptz,
          ${data.status === 'CLOSED' ? terminalAt : null}::timestamptz,
          ${JSON.stringify(metadata)}::jsonb
        ) returning id`.execute(transaction);
      orderId = inserted.rows[0]?.id;
      if (!orderId) throw new CommerceSyncApplyError('COMMERCE_SYNC_ORDER_WRITE_FAILED', true);
    }
    await this.upsertMapping(transaction, {
      tenantId,
      storeId,
      connectionId,
      entityType: 'ORDER',
      canonicalId: orderId,
      externalId: command.externalId,
      dataHash,
    });

    // Replace lines atomically (DELETE granted for order_lines only,
    // migration 0066; RLS keeps it tenant-scoped).
    await sql`
      delete from commerce.order_lines
      where order_id = ${orderId}::uuid and store_id = ${storeId}::uuid`.execute(transaction);
    for (const line of data.lines) {
      let productId: string | null = null;
      let variantId: string | null = null;
      if (line.variantExternalId) {
        variantId =
          (await this.mappedCanonicalId(
            transaction,
            connectionId,
            'VARIANT',
            line.variantExternalId,
          )) ?? null;
        if (variantId) {
          const variant = await sql<{ product_id: string }>`
            select product_id from commerce.variants
            where id = ${variantId}::uuid and store_id = ${storeId}::uuid`.execute(transaction);
          productId = variant.rows[0]?.product_id ?? null;
          if (!productId) variantId = null;
        }
      }
      if (!productId && line.productExternalId) {
        productId =
          (await this.mappedCanonicalId(
            transaction,
            connectionId,
            'PRODUCT',
            line.productExternalId,
          )) ?? null;
      }
      const lineTotal = Math.max(
        0,
        line.quantity * line.unitPriceMinor - line.discountMinor + line.taxMinor,
      );
      await sql`
        insert into commerce.order_lines (
          tenant_id, store_id, order_id, product_id, variant_id, sku, title,
          quantity, unit_price_minor, discount_minor, tax_minor, total_minor, metadata
        ) values (
          ${tenantId}::uuid, ${storeId}::uuid, ${orderId}::uuid, ${productId}::uuid,
          ${variantId}::uuid, ${line.sku ?? null}, ${line.title}, ${line.quantity},
          ${line.unitPriceMinor}, ${line.discountMinor}, ${line.taxMinor}, ${lineTotal},
          ${JSON.stringify({
            ...(line.externalId ? { externalId: line.externalId } : {}),
            ...(line.productExternalId ? { productExternalId: line.productExternalId } : {}),
            ...(line.variantExternalId ? { variantExternalId: line.variantExternalId } : {}),
          })}::jsonb
        )`.execute(transaction);
    }
    return orderId;
  }

  private async applyStoreUninstalled(
    transaction: PlatformTransaction,
    tenantId: string,
    connectionId: string,
    storeId: string,
  ): Promise<string> {
    void tenantId;
    await sql`
      update commerce.stores
      set status = 'PAUSED',
          metadata = metadata || ${JSON.stringify({ uninstalledAt: new Date().toISOString() })}::jsonb,
          updated_at = now()
      where id = ${storeId}::uuid and status = 'ACTIVE'`.execute(transaction);
    await sql`
      update commerce.provider_mappings
      set state = 'STALE', updated_at = now()
      where connection_id = ${connectionId}::uuid and entity_type = 'STORE'`.execute(transaction);
    return storeId;
  }

  private async recordFailure(row: ClaimedSyncCommand, error: unknown): Promise<void> {
    const failure =
      error instanceof CommerceSyncApplyError
        ? error
        : new CommerceSyncApplyError('COMMERCE_SYNC_APPLY_FAILED', true);
    await withTenantTransaction(
      this.database,
      {
        tenantId: row.tenant_id,
        actorId: null,
        subject: 'worker:commerce-sync-applier',
        requestId: row.application_id,
      },
      async (transaction) => {
        const updated = await sql<{ state: string; attempts: number }>`
          update commerce.sync_command_applications
          set attempts = case when ${failure.retryable} then attempts + 1
                else ${maximumApplyAttempts} end,
              state = case
                when not ${failure.retryable} or attempts + 1 >= ${maximumApplyAttempts}
                  then 'DEAD_LETTER' else 'FAILED' end,
              last_error = ${failure.code},
              claimed_by = null, claimed_at = null,
              next_attempt_at = case
                when not ${failure.retryable} or attempts + 1 >= ${maximumApplyAttempts}
                  then 'infinity'::timestamptz
                else now() + make_interval(secs => least(3600, 2 ^ least(attempts + 1, 10)))
              end,
              updated_at = now()
          where id = ${row.application_id}::uuid and claimed_by = ${this.workerId}
          returning state, attempts`.execute(transaction);
        const result = updated.rows[0];
        if (!result || result.state !== 'DEAD_LETTER') return;
        await sql`
          insert into platform.dead_letters (
            tenant_id, source, event_type, source_event_id, payload,
            error_code, error_message, attempts
          ) values (
            ${row.tenant_id}::uuid, 'commerce-sync-applier',
            'commerce.sync.command_received', ${row.outbox_event_id},
            ${JSON.stringify({ dedupeKey: row.dedupe_key })}::jsonb,
            ${failure.retryable ? 'COMMERCE_SYNC_MAX_ATTEMPTS' : 'COMMERCE_SYNC_NON_RETRYABLE'},
            ${failure.code}, ${result.attempts}
          )`.execute(transaction);
        await sql`
          insert into platform.outbox_events (
            tenant_id, event_type, source, correlation_id, causation_id,
            actor_type, resource_type, resource_id, data, dedupe_key
          ) values (
            ${row.tenant_id}::uuid, 'commerce.sync.dead_lettered',
            'commerce-sync-applier', ${row.application_id}, ${row.outbox_event_id},
            'INTEGRATION', 'commerce.sync_command', ${row.application_id},
            ${JSON.stringify({ attempts: result.attempts, errorCode: failure.code })}::jsonb,
            ${`commerce-sync-dead-letter:${row.application_id}`}
          ) on conflict (tenant_id, dedupe_key) where dedupe_key is not null do nothing`.execute(
          transaction,
        );
      },
    );
  }
}
