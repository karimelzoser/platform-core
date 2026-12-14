import {
  assertConnectorRegistrySafeForEnvironment,
  ConnectorRegistry,
  createEnvSecretResolver,
  createEmailConnector,
  createGenericApiConnector,
  createInstagramMessagingConnector,
  createMessengerPlatformConnector,
  createCarrierConnector,
  createPaymentConnector,
  createShopifyConnector,
  createWebChatConnector,
  createWooCommerceConnector,
  createWhatsAppCloudApiConnector,
  developmentApiConnector,
  developmentEmailConnector,
  developmentInstagramMessagingConnector,
  developmentMessengerPlatformConnector,
  developmentMetaEmbeddedSignupConnector,
  developmentShopifyPublicAppConnector,
  developmentWebChatConnector,
  developmentWhatsAppCloudApiConnector,
  developmentWooCommerceConnector,
} from '@platform/connectors';
import type { WorkerConfig } from './config.js';

/**
 * Builds the runtime connector registry. Development fixtures register only
 * outside production with explicit enablement (config validation already
 * refuses the production+fixtures combination); the boot assertion is the
 * second, independent line of defence and runs before work is processed.
 * Real provider adapters (workstream 7) register only when explicitly
 * configured. The WhatsApp Cloud API adapter resolves per-connection
 * credentials through the env-backed secret resolver at provider-call time;
 * with a flag off, production has no route for that provider at all
 * (fail closed, never a fixture fallback).
 */
export function createRuntimeConnectorRegistry(
  config: Pick<
    WorkerConfig,
    | 'APP_ENV'
    | 'ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES'
    | 'ENABLE_WHATSAPP_CLOUD_API_CONNECTOR'
    | 'ENABLE_INSTAGRAM_MESSAGING_CONNECTOR'
    | 'ENABLE_MESSENGER_PLATFORM_CONNECTOR'
    | 'ENABLE_EMAIL_CONNECTOR'
    | 'EMAIL_PROVIDER_API_BASE_URL'
    | 'ENABLE_WEB_CHAT_CONNECTOR'
    | 'ENABLE_GENERIC_API_CONNECTOR'
    | 'ENABLE_SHOPIFY_CONNECTOR'
    | 'ENABLE_WOOCOMMERCE_CONNECTOR'
    | 'ENABLE_CARRIER_CONNECTOR'
    | 'CARRIER_PROVIDER_API_BASE_URL'
    | 'ENABLE_PAYMENT_CONNECTOR'
    | 'PAYMENT_PROVIDER_API_BASE_URL'
  >,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): ConnectorRegistry {
  const registry = new ConnectorRegistry();
  if (config.APP_ENV !== 'production' && config.ENABLE_DEVELOPMENT_CONNECTOR_FIXTURES) {
    registry.register(developmentApiConnector);
    registry.register(developmentEmailConnector);
    registry.register(developmentInstagramMessagingConnector);
    registry.register(developmentMessengerPlatformConnector);
    registry.register(developmentMetaEmbeddedSignupConnector);
    registry.register(developmentShopifyPublicAppConnector);
    registry.register(developmentWebChatConnector);
    registry.register(developmentWhatsAppCloudApiConnector);
    registry.register(developmentWooCommerceConnector);
  }
  if (config.ENABLE_WHATSAPP_CLOUD_API_CONNECTOR) {
    registry.register(
      createWhatsAppCloudApiConnector({ secretResolver: createEnvSecretResolver(environment) }),
    );
  }
  if (config.ENABLE_INSTAGRAM_MESSAGING_CONNECTOR) {
    registry.register(
      createInstagramMessagingConnector({ secretResolver: createEnvSecretResolver(environment) }),
    );
  }
  if (config.ENABLE_MESSENGER_PLATFORM_CONNECTOR) {
    registry.register(
      createMessengerPlatformConnector({ secretResolver: createEnvSecretResolver(environment) }),
    );
  }
  if (config.ENABLE_EMAIL_CONNECTOR) {
    // Config validation requires the operator provider origin with the flag.
    registry.register(
      createEmailConnector({
        secretResolver: createEnvSecretResolver(environment),
        providerBaseUrl: config.EMAIL_PROVIDER_API_BASE_URL ?? '',
      }),
    );
  }
  if (config.ENABLE_WEB_CHAT_CONNECTOR) {
    registry.register(
      createWebChatConnector({ secretResolver: createEnvSecretResolver(environment) }),
    );
  }
  if (config.ENABLE_GENERIC_API_CONNECTOR) {
    registry.register(
      createGenericApiConnector({ secretResolver: createEnvSecretResolver(environment) }),
    );
  }
  if (config.ENABLE_SHOPIFY_CONNECTOR) {
    registry.register(
      createShopifyConnector({ secretResolver: createEnvSecretResolver(environment) }),
    );
  }
  if (config.ENABLE_WOOCOMMERCE_CONNECTOR) {
    registry.register(
      createWooCommerceConnector({ secretResolver: createEnvSecretResolver(environment) }),
    );
  }
  if (config.ENABLE_CARRIER_CONNECTOR) {
    // Config validation requires the operator provider origin with the flag.
    registry.register(
      createCarrierConnector({
        secretResolver: createEnvSecretResolver(environment),
        providerBaseUrl: config.CARRIER_PROVIDER_API_BASE_URL ?? '',
      }),
    );
  }
  if (config.ENABLE_PAYMENT_CONNECTOR) {
    registry.register(
      createPaymentConnector({
        secretResolver: createEnvSecretResolver(environment),
        providerBaseUrl: config.PAYMENT_PROVIDER_API_BASE_URL ?? '',
      }),
    );
  }
  assertConnectorRegistrySafeForEnvironment(registry.keys(), config.APP_ENV);
  return registry;
}
