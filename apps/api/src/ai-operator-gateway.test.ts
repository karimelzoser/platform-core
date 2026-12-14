import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FakeOperatorGateway,
  HttpOperatorGateway,
  OperatorGatewayError,
  type OperatorGatewayRequest,
} from './ai-operator-gateway.js';

const TICKET_ID = 'aaaaaaaa-0000-0000-0000-000000000902';

function request(overrides: Partial<OperatorGatewayRequest> = {}): OperatorGatewayRequest {
  return {
    tenantId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    actorId: 'ai:aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    operatorId: 'support',
    mode: 'SUGGEST',
    language: 'en',
    systemPrompt: 'You are support.',
    userText: 'Assign my ticket',
    knowledgeContext: null,
    allowedTools: [{ toolId: 'ticket.assign', toolVersion: 1 }],
    maxOutputTokens: 512,
    idempotencyKey: 'operator-run:test',
    correlationId: 'correlation-1',
    ...overrides,
  };
}

void describe('fake operator gateway', () => {
  void it('is labelled fake and emits validated proposals only', async () => {
    const gateway = new FakeOperatorGateway();
    const completion = await gateway.complete(
      request({
        userText: `tool: ${JSON.stringify({ tool_id: 'ticket.assign', input: { ticketId: TICKET_ID } })}`,
      }),
    );
    assert.equal(completion.fake, true);
    assert.equal(completion.provider, 'fake');
    assert.deepEqual(completion.proposals, [
      { toolId: 'ticket.assign', toolVersion: 1, input: { ticketId: TICKET_ID } },
    ]);
    const answer = await gateway.complete(request({ userText: 'Hello' }));
    assert.match(answer.content ?? '', /\[fake-provider\]/);
  });

  void it('rejects smuggled fields in a proposal', async () => {
    const gateway = new FakeOperatorGateway();
    await assert.rejects(
      gateway.complete(
        request({
          userText: `tool: ${JSON.stringify({
            tool_id: 'ticket.assign',
            input: { ticketId: TICKET_ID, tenantId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
          })}`,
        }),
      ),
      (error: unknown) =>
        error instanceof OperatorGatewayError && error.code === 'invalid_proposal',
    );
  });
});

void describe('http operator gateway', () => {
  void it('maps mode, sends only the allowlisted subset, re-validates proposals', async () => {
    let sentBody: Record<string, unknown> = {};
    let sentAuth = '';
    const fetchImpl = ((_url: string, init: RequestInit) => {
      sentBody = JSON.parse(init.body as string) as Record<string, unknown>;
      sentAuth = String((init.headers as Record<string, string>).authorization);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            model_id: 'model-1',
            provider: 'openai_compatible',
            content: null,
            tool_proposals: [
              {
                tool_id: 'ticket.assign',
                version: 1,
                input: { ticketId: TICKET_ID },
                execution: 'proposal_only',
              },
            ],
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              estimated_cost: '0.0123',
              currency: 'USD',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    }) as typeof fetch;
    const gateway = new HttpOperatorGateway(
      'http://ai-gateway:8000',
      'test-token-0123456789',
      fetchImpl,
    );
    const completion = await gateway.complete(request({ mode: 'AUTO_WITHIN_POLICY' }));
    assert.equal(sentBody.mode, 'AUTONOMOUS');
    assert.equal(sentBody.capability, 'tool_proposals');
    assert.deepEqual(sentBody.allowed_tools, [{ tool_id: 'ticket.assign', version: 1 }]);
    assert.equal(sentAuth, 'Bearer test-token-0123456789');
    assert.equal(completion.fake, false);
    assert.equal(completion.estimatedCostMinor, 2);
    assert.deepEqual(completion.proposals[0]?.input, { ticketId: TICKET_ID });
  });

  void it('provider_not_configured maps to provider_unavailable, never a fake answer', async () => {
    const fetchImpl = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ detail: 'provider_not_configured' }), { status: 503 }),
      )) as typeof fetch;
    const gateway = new HttpOperatorGateway(
      'http://ai-gateway:8000',
      'test-token-0123456789',
      fetchImpl,
    );
    await assert.rejects(
      gateway.complete(request()),
      (error: unknown) =>
        error instanceof OperatorGatewayError && error.code === 'provider_unavailable',
    );
  });

  void it('unreachable gateway maps to provider_unavailable', async () => {
    const fetchImpl = (() => Promise.reject(new Error('ECONNREFUSED'))) as typeof fetch;
    const gateway = new HttpOperatorGateway(
      'http://ai-gateway:8000',
      'test-token-0123456789',
      fetchImpl,
    );
    await assert.rejects(
      gateway.complete(request()),
      (error: unknown) =>
        error instanceof OperatorGatewayError && error.code === 'provider_unavailable',
    );
  });
});
