import { commandObserver } from './observability.js';
import { CommandAuthorizer, OpaClient } from '@platform/authorization';
import { CommandExecutor } from '@platform/command-execution';
import { eventEnvelopeSchema } from '@platform/contracts';
import { sql, withTenantTransaction, type PlatformDatabase } from '@platform/database';
import {
  campaignWorkflowReferenceSchema,
  type CampaignWorkflowReference,
} from '@platform/campaigns';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { AckPolicy, DeliverPolicy, StringCodec, type NatsConnection } from 'nats';
import { fileURLToPath } from 'node:url';
import { createCampaignActivities } from './campaigns-activities.js';
import {
  COORDINATION_MAX_DELIVER,
  handleCoordinationFailure,
  startOrSignalWorkflow,
} from './coordination-support.js';

const taskQueue = 'platform-campaigns-v1';
const codec = StringCodec();

/** A durable consumer starts/signals workflows only from verified committed events. */
export async function startCampaignOrchestrator(options: {
  database: PlatformDatabase;
  nats: NatsConnection;
  address: string;
  namespace: string;
  opaUrl: string;
}): Promise<{ ready(): boolean; close(): Promise<void> }> {
  const connection = await Connection.connect({ address: options.address });
  const native = await NativeConnection.connect({ address: options.address });
  const client = new Client({ connection, namespace: options.namespace });
  const commands = new CommandExecutor(
    options.database,
    new CommandAuthorizer(
      new OpaClient({
        endpoint: new URL('/v1/data/platform/authorization/decision', options.opaUrl),
      }),
    ),
    undefined,
    { observer: commandObserver },
  );
  const activities = createCampaignActivities(options.database, commands);
  const worker = await Worker.create({
    connection: native,
    namespace: options.namespace,
    taskQueue,
    workflowsPath: fileURLToPath(new URL('./campaigns-workflows.js', import.meta.url)),
    activities: { ...activities },
  });
  const manager = await options.nats.jetstreamManager();
  const durable = 'platform-campaigns-v1';
  try {
    await manager.consumers.info('PLATFORM_EVENTS', durable);
  } catch {
    await manager.consumers.add('PLATFORM_EVENTS', {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      filter_subject: 'platform.campaigns.>',
      max_deliver: COORDINATION_MAX_DELIVER,
      ack_wait: 30_000_000_000,
    });
  }
  const consumer = await options.nats.jetstream().consumers.get('PLATFORM_EVENTS', durable);
  const messages = await consumer.consume({ max_messages: 10 });
  const execution = worker.run();
  let failed = false;
  const consumption = (async () => {
    for await (const message of messages) {
      try {
        const event = eventEnvelopeSchema.parse(JSON.parse(codec.decode(message.data)) as unknown);
        if (
          ![
            'campaigns.campaign.scheduled',
            'campaigns.campaign.launched',
            'campaigns.campaign.paused',
            'campaigns.campaign.resumed',
            'campaigns.campaign.cancelled',
          ].includes(event.type)
        ) {
          message.ack();
          continue;
        }
        const reference = await committedReference(options.database, event);
        await activities.campaignSnapshot(reference);
        await startOrSignalWorkflow({
          client,
          workflowType: 'campaignScheduleWorkflow',
          taskQueue,
          workflowId: reference.workflowId,
          reference,
          mode: event.type === 'campaigns.campaign.scheduled' ? 'start' : 'signal',
          signalName: 'refreshCampaign',
        });
        message.ack();
      } catch (error) {
        handleCoordinationFailure('campaign', message, error);
      }
    }
  })();
  // Keep asynchronous failures visible; shutdown does not silently orphan pollers.
  void execution.catch(() => {
    failed = true;
    messages.stop();
  });
  void consumption.catch(() => {
    failed = true;
  });
  return {
    ready: () => !failed && worker.getState() === 'RUNNING',
    close: async () => {
      messages.stop();
      if (worker.getState() === 'RUNNING') worker.shutdown();
      await Promise.all([execution, consumption]);
      await native.close();
      await connection.close();
    },
  };
}

async function committedReference(
  database: PlatformDatabase,
  event: ReturnType<typeof eventEnvelopeSchema.parse>,
): Promise<CampaignWorkflowReference> {
  return withTenantTransaction(
    database,
    {
      tenantId: event.tenantId,
      actorId: null,
      subject: 'worker:campaign-orchestrator',
      requestId: event.id,
    },
    async (transaction) => {
      const result = await sql<{
        campaign_id: string;
        run_id: string;
        workflow_id: string;
        creation_event_id: string;
      }>`
      select run.campaign_id, run.id as run_id,
        run.temporal_workflow_id as workflow_id, origin.id as creation_event_id
      from platform.outbox_events delivered
      join campaigns.runs run on run.tenant_id = delivered.tenant_id
        and run.id::text = delivered.data->>'runId'
      join platform.outbox_events origin on origin.tenant_id = run.tenant_id
        and origin.event_type = 'campaigns.campaign.scheduled' and origin.event_version = 1
        and origin.data->>'runId' = run.id::text
      where delivered.id = ${event.id}::uuid and delivered.event_type = ${event.type}
        and delivered.event_version = ${event.version}
    `.execute(transaction);
      const row = result.rows[0];
      if (!row) throw new Error('Committed campaign event was not found');
      return campaignWorkflowReferenceSchema.parse({
        tenantId: event.tenantId,
        campaignId: row.campaign_id,
        runId: row.run_id,
        creationEventId: row.creation_event_id,
        workflowId: row.workflow_id,
      });
    },
  );
}
