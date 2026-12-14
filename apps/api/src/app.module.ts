import { Module } from '@nestjs/common';
import { CommandAuthorizer, OpaClient } from '@platform/authorization';
import { CommandExecutor } from '@platform/command-execution';
import { CommerceService } from '@platform/commerce';
import { OrderWorkflowService } from '@platform/commerce/order-workflows';
import { ConnectorRegistry } from '@platform/connectors';
import { CustomerService } from '@platform/crm';
import { createFakeEmbedder } from '@platform/knowledge';
import { LocalMediaStore } from '@platform/media';
import {
  FakeOperatorGateway,
  HttpOperatorGateway,
  UnconfiguredOperatorGateway,
  type OperatorGateway,
} from './ai-operator-gateway.js';
import { AiOperatorsController } from './ai-operators.controller.js';
import { AiOperatorsService } from './ai-operators.service.js';
import { AiOperatorChannelProcessor } from './ai-operator-channel-processor.js';
import { hostname } from 'node:os';
import { AiToolsController } from './ai-tools.controller.js';
import { AiToolsService } from './ai-tools.service.js';
import { KnowledgeController } from './knowledge.controller.js';
import { KnowledgeService } from './knowledge.service.js';
import { AnalyticsController } from './analytics.controller.js';
import { AnalyticsService } from './analytics.service.js';
import { BillingController } from './billing.controller.js';
import { BillingQuotaService, BillingService } from './billing.service.js';
import { ApprovalService } from './approval.service.js';
import { ApprovalsController } from './approvals.controller.js';
import { ApiDatabaseService } from './api-database.service.js';
import { AuthenticatedContextService } from './authenticated-context.service.js';
import { AutomationsController } from './automations.controller.js';
import { AutomationsService } from './automations.service.js';
import { CampaignsController } from './campaigns.controller.js';
import { CampaignsService } from './campaigns.service.js';
import { CommerceController } from './commerce.controller.js';
import { ConfigurationController } from './configuration.controller.js';
import { ConfigurationService } from './configuration.service.js';
import { loadApiConfig } from './config.js';
import { HealthController } from './health.controller.js';
import { commandObserver } from './observability.js';
import { createRuntimeConnectorRegistry } from './connector-registry.js';
import { CustomersController } from './customers.controller.js';
import { CustomDataController } from './custom-data.controller.js';
import { CustomDataService } from './custom-data.service.js';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';
import { DeveloperController } from './developer.controller.js';
import { GovernanceController } from './governance.controller.js';
import { GovernanceService } from './governance.service.js';
import { DeveloperService } from './developer.service.js';
import { IdentityController } from './identity.controller.js';
import { IdentityService } from './identity.service.js';
import { OnboardingController } from './onboarding.controller.js';
import { OperationsController } from './operations.controller.js';
import { OperationsService } from './operations.service.js';
import { OnboardingService } from './onboarding.service.js';
import { RecoveryController } from './recovery.controller.js';
import { RecoveryService } from './recovery.service.js';
import { ReturnsController } from './returns.controller.js';
import { ReturnsService } from './returns.service.js';
import { SalesController } from './sales.controller.js';
import { SalesService } from './sales.service.js';
import { SessionController } from './session.controller.js';
import { WebhookController } from './webhook.controller.js';
import { WebhookIngressService } from './webhook-ingress.service.js';
import { MessagingController } from './messaging.controller.js';
import { MessagingService } from './messaging.service.js';
import { MediaService } from './media.service.js';
import { MediaController } from './media.controller.js';
import { TicketsController } from './tickets.controller.js';
import { TicketsService } from './tickets.service.js';
import { IntegrationsController } from './integrations.controller.js';
import { IntegrationService } from './integration.service.js';
import { ShippingController } from './shipping.controller.js';
import { ShippingService } from './shipping.service.js';
import { ShippingRoutingController } from './shipping-routing.controller.js';
import { ShippingRoutingService } from './shipping-routing.service.js';

@Module({
  controllers: [
    HealthController,
    SessionController,
    IdentityController,
    OnboardingController,
    WebhookController,
    CustomersController,
    ApprovalsController,
    MessagingController,
    TicketsController,
    MediaController,
    IntegrationsController,
    CommerceController,
    ShippingController,
    ShippingRoutingController,
    ReturnsController,
    RecoveryController,
    SalesController,
    CampaignsController,
    AutomationsController,
    AiToolsController,
    AiOperatorsController,
    KnowledgeController,
    CustomDataController,
    AnalyticsController,
    BillingController,
    DeveloperController,
    GovernanceController,
    ConfigurationController,
    OperationsController,
    AdminController,
  ],
  providers: [
    ApiDatabaseService,
    {
      // API-key bearer tokens resolve through DeveloperService into a
      // scoped SERVICE context; Keycloak JWTs keep the membership path.
      provide: AuthenticatedContextService,
      useFactory: (database: ApiDatabaseService, developer: DeveloperService) =>
        new AuthenticatedContextService(database, developer),
      inject: [ApiDatabaseService, DeveloperService],
    },
    ApprovalService,
    OperationsService,
    WebhookIngressService,
    MessagingService,
    MediaService,
    TicketsService,
    {
      provide: IntegrationService,
      useFactory: (
        database: ApiDatabaseService,
        commands: CommandExecutor,
        connectors: ConnectorRegistry,
      ) => new IntegrationService(database.database, commands, connectors),
      inject: [ApiDatabaseService, CommandExecutor, ConnectorRegistry],
    },
    {
      provide: CommerceService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new CommerceService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: OrderWorkflowService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new OrderWorkflowService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: ShippingService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new ShippingService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: ShippingRoutingService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new ShippingRoutingService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: IdentityService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new IdentityService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: OnboardingService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new OnboardingService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: ReturnsService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new ReturnsService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: RecoveryService,
      useFactory: (
        database: ApiDatabaseService,
        commands: CommandExecutor,
        messaging: MessagingService,
      ) => new RecoveryService(database.database, commands, messaging),
      inject: [ApiDatabaseService, CommandExecutor, MessagingService],
    },
    {
      provide: CampaignsService,
      useFactory: (
        database: ApiDatabaseService,
        commands: CommandExecutor,
        messaging: MessagingService,
      ) => new CampaignsService(database.database, commands, messaging),
      inject: [ApiDatabaseService, CommandExecutor, MessagingService],
    },
    {
      provide: AutomationsService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new AutomationsService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: ConfigurationService,
      useFactory: (
        database: ApiDatabaseService,
        commands: CommandExecutor,
        identity: IdentityService,
        onboarding: OnboardingService,
        automations: AutomationsService,
      ) => new ConfigurationService(database.database, commands, identity, onboarding, automations),
      inject: [
        ApiDatabaseService,
        CommandExecutor,
        IdentityService,
        OnboardingService,
        AutomationsService,
      ],
    },
    {
      provide: SalesService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new SalesService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: LocalMediaStore,
      useFactory: () => new LocalMediaStore(loadApiConfig().MEDIA_LOCAL_ROOT),
    },
    {
      provide: ConnectorRegistry,
      useFactory: () => createRuntimeConnectorRegistry(loadApiConfig()),
    },
    {
      provide: CommandExecutor,
      useFactory: (database: ApiDatabaseService) =>
        new CommandExecutor(
          database.database,
          new CommandAuthorizer(
            new OpaClient({
              endpoint: new URL(
                '/v1/data/platform/authorization/decision',
                loadApiConfig().OPA_URL,
              ),
            }),
          ),
          undefined,
          { observer: commandObserver },
        ),
      inject: [ApiDatabaseService],
    },
    {
      provide: CustomerService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new CustomerService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: KnowledgeService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new KnowledgeService(
          database.database,
          commands,
          // No real embedding provider is configured yet: keyword-only
          // retrieval, or the labelled fake embedder when explicitly enabled
          // outside production (config refuses it in production).
          loadApiConfig().ENABLE_FAKE_EMBEDDER ? createFakeEmbedder() : null,
        ),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: AnalyticsService,
      useFactory: (database: ApiDatabaseService) => new AnalyticsService(database.database),
      inject: [ApiDatabaseService],
    },
    {
      provide: BillingService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new BillingService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      // The shared quota gate wired into the AI tool, AI operator and
      // campaign-launch entry points below.
      provide: BillingQuotaService,
      useFactory: (database: ApiDatabaseService) => new BillingQuotaService(database.database),
      inject: [ApiDatabaseService],
    },
    {
      provide: DeveloperService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new DeveloperService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: GovernanceService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new GovernanceService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      provide: CustomDataService,
      useFactory: (database: ApiDatabaseService, commands: CommandExecutor) =>
        new CustomDataService(database.database, commands),
      inject: [ApiDatabaseService, CommandExecutor],
    },
    {
      // Admin Control Center aggregates existing systems; billing and
      // stuck-items summaries come from their owning services, and the
      // health panel probes only what the API is configured to reach.
      provide: AdminService,
      useFactory: (
        database: ApiDatabaseService,
        billing: BillingService,
        operations: OperationsService,
      ) => {
        const config = loadApiConfig();
        return new AdminService(database.database, {
          billingOverview: (context) => billing.overview(context),
          stuckTotals: async (context) => (await operations.stuckItems(context)).totals,
          opaUrl: config.OPA_URL,
          aiGatewayUrl: config.AI_GATEWAY_URL,
          aiGatewayFake: config.ENABLE_FAKE_OPERATOR_PROVIDER,
          workerHealthFile: config.WORKER_HEALTH_FILE,
        });
      },
      inject: [ApiDatabaseService, BillingService, OperationsService],
    },
    {
      provide: AiOperatorsService,
      useFactory: (
        database: ApiDatabaseService,
        commands: CommandExecutor,
        aiTools: AiToolsService,
        knowledge: KnowledgeService,
      ) => {
        const config = loadApiConfig();
        // No gateway configured = operators fail closed (handover), never a
        // fabricated model. The labelled fake is explicit opt-in outside
        // production (config refuses it in production).
        const gateway: OperatorGateway = config.ENABLE_FAKE_OPERATOR_PROVIDER
          ? new FakeOperatorGateway()
          : config.AI_GATEWAY_URL && config.AI_GATEWAY_SERVICE_TOKEN
            ? new HttpOperatorGateway(config.AI_GATEWAY_URL, config.AI_GATEWAY_SERVICE_TOKEN)
            : new UnconfiguredOperatorGateway();
        return new AiOperatorsService(database.database, commands, {
          aiTools,
          knowledge,
          gateway,
        });
      },
      inject: [ApiDatabaseService, CommandExecutor, AiToolsService, KnowledgeService],
    },
    {
      // Claims deduped inbound channel triggers (worker JetStream intake,
      // migration 0067) and runs them through AiOperatorsService. Started
      // on an interval in main.ts.
      provide: AiOperatorChannelProcessor,
      useFactory: (database: ApiDatabaseService, operators: AiOperatorsService) =>
        new AiOperatorChannelProcessor(
          database.database,
          operators,
          `api-${hostname()}-${String(process.pid)}`,
        ),
      inject: [ApiDatabaseService, AiOperatorsService],
    },
    {
      provide: AiToolsService,
      useFactory: (
        database: ApiDatabaseService,
        commands: CommandExecutor,
        tickets: TicketsService,
        messaging: MessagingService,
        sales: SalesService,
        customers: CustomerService,
        orders: OrderWorkflowService,
        recovery: RecoveryService,
        returns: ReturnsService,
        campaigns: CampaignsService,
        shipping: ShippingService,
      ) =>
        new AiToolsService(database.database, commands, {
          tickets,
          messaging,
          sales,
          customers,
          orders,
          recovery,
          returns,
          campaigns,
          shipping,
        }),
      inject: [
        ApiDatabaseService,
        CommandExecutor,
        TicketsService,
        MessagingService,
        SalesService,
        CustomerService,
        OrderWorkflowService,
        RecoveryService,
        ReturnsService,
        CampaignsService,
        ShippingService,
      ],
    },
  ],
})
// A Nest module is a declarative boundary; it intentionally has no members.
// eslint-disable-next-line @typescript-eslint/no-extraneous-class
export class AppModule {}
