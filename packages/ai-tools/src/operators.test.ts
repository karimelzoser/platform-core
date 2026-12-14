import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveAiTool } from './index.js';
import {
  AI_OPERATORS,
  checkOperatorCaps,
  decideOperatorProposal,
  defaultTenantOperatorConfig,
  detectHandoverTrigger,
  effectiveOperatorTools,
  gatewayModeFor,
  operatorAllowsTool,
  resolveOperator,
  validateOperatorRegistry,
  validateTenantOperatorConfig,
  type OperatorDefinition,
} from './operators.js';

void describe('operator registry', () => {
  void it('defines the ten required operators, all OFF by default', () => {
    assert.deepEqual(
      AI_OPERATORS.map((operator) => operator.id),
      [
        'support',
        'sales',
        'lead-qualification',
        'order',
        'confirmation',
        'recovery',
        'shipping',
        'returns',
        'campaign-assistant',
        'moderator',
      ],
    );
    for (const operator of AI_OPERATORS) {
      assert.equal(operator.defaultMode, 'OFF');
      assert.deepEqual(operator.allowedModes, [
        'OFF',
        'SUGGEST',
        'APPROVE_EACH',
        'AUTO_WITHIN_POLICY',
      ]);
      assert.ok(operator.caps.dailyRunCap > 0);
      assert.ok(operator.handoverTriggers.includes('customer_requests_human'));
    }
    assert.deepEqual(validateOperatorRegistry(AI_OPERATORS), []);
  });

  void it('every allowed tool is a catalog subset member at an exact version', () => {
    for (const operator of AI_OPERATORS)
      for (const grant of operator.allowedTools)
        assert.equal(resolveAiTool(grant.toolId, grant.toolVersion).id, grant.toolId);
    assert.equal(operatorAllowsTool(resolveOperator('support'), 'lead.qualify', 1), false);
    assert.equal(operatorAllowsTool(resolveOperator('sales'), 'lead.qualify', 1), true);
  });

  void it('registry validation rejects tools outside the catalog and non-OFF defaults', () => {
    const support = resolveOperator('support');
    const widened: OperatorDefinition = {
      ...support,
      allowedTools: [{ toolId: 'order.refund', toolVersion: 1 }],
    };
    assert.match(validateOperatorRegistry([widened]).join(';'), /not in the ai-tools catalog/);
    const unsafeDefault = {
      ...support,
      defaultMode: 'AUTO_WITHIN_POLICY',
    } as unknown as OperatorDefinition;
    assert.match(validateOperatorRegistry([unsafeDefault]).join(';'), /default mode must be OFF/);
  });

  void it('maps operator modes to gateway modes at one point', () => {
    assert.equal(gatewayModeFor('OFF'), 'OFF');
    assert.equal(gatewayModeFor('SUGGEST'), 'COPILOT');
    assert.equal(gatewayModeFor('APPROVE_EACH'), 'APPROVAL');
    assert.equal(gatewayModeFor('AUTO_WITHIN_POLICY'), 'AUTONOMOUS');
  });
});

void describe('tenant config narrowing', () => {
  void it('accepts narrower caps and tool subsets, rejects widening', () => {
    const support = resolveOperator('support');
    const base = defaultTenantOperatorConfig(support);
    assert.deepEqual(validateTenantOperatorConfig(support, base), []);
    assert.deepEqual(
      validateTenantOperatorConfig(support, {
        ...base,
        mode: 'SUGGEST',
        toolGrants: [{ toolId: 'ticket.assign', toolVersion: 1 }],
        caps: { ...base.caps, dailyRunCap: 10 },
      }),
      [],
    );
    assert.match(
      validateTenantOperatorConfig(support, {
        ...base,
        toolGrants: [{ toolId: 'lead.qualify', toolVersion: 1 }],
      }).join(';'),
      /outside the support allowed set/,
    );
    assert.match(
      validateTenantOperatorConfig(support, {
        ...base,
        caps: { ...base.caps, dailyRunCap: base.caps.dailyRunCap + 1 },
      }).join(';'),
      /exceeds the operator definition cap/,
    );
  });

  void it('effective tools are definition ∩ tenant grants', () => {
    const support = resolveOperator('support');
    const base = defaultTenantOperatorConfig(support);
    assert.equal(effectiveOperatorTools(support, base).length, support.allowedTools.length);
    assert.deepEqual(
      effectiveOperatorTools(support, {
        ...base,
        toolGrants: [{ toolId: 'ticket.resolve', toolVersion: 1 }],
      }).map((tool) => tool.id),
      ['ticket.resolve'],
    );
    assert.deepEqual(effectiveOperatorTools(support, { ...base, toolGrants: [] }), []);
  });
});

void describe('mode gates', () => {
  const low = resolveAiTool('ticket.assign', 1);
  const medium = resolveAiTool('ticket.resolve', 1);
  const high = resolveAiTool('ticket.sla_policy.archive', 1);

  void it('OFF and kill switch reject everything', () => {
    assert.equal(
      decideOperatorProposal({ mode: 'OFF', killSwitch: false, tool: low, toolAllowed: true })
        .action,
      'reject',
    );
    assert.equal(
      decideOperatorProposal({
        mode: 'AUTO_WITHIN_POLICY',
        killSwitch: true,
        tool: low,
        toolAllowed: true,
      }).action,
      'reject',
    );
  });

  void it('SUGGEST records without executing, even for HIGH', () => {
    assert.equal(
      decideOperatorProposal({ mode: 'SUGGEST', killSwitch: false, tool: low, toolAllowed: true })
        .action,
      'suggest',
    );
    assert.equal(
      decideOperatorProposal({ mode: 'SUGGEST', killSwitch: false, tool: high, toolAllowed: true })
        .action,
      'suggest',
    );
  });

  void it('APPROVE_EACH parks every proposal', () => {
    for (const tool of [low, medium, high])
      assert.equal(
        decideOperatorProposal({
          mode: 'APPROVE_EACH',
          killSwitch: false,
          tool,
          toolAllowed: true,
        }).action,
        'park_approval',
      );
  });

  void it('AUTO executes only LOW/MEDIUM; HIGH always parks', () => {
    assert.equal(
      decideOperatorProposal({
        mode: 'AUTO_WITHIN_POLICY',
        killSwitch: false,
        tool: low,
        toolAllowed: true,
      }).action,
      'execute',
    );
    assert.equal(
      decideOperatorProposal({
        mode: 'AUTO_WITHIN_POLICY',
        killSwitch: false,
        tool: medium,
        toolAllowed: true,
      }).action,
      'execute',
    );
    const parked = decideOperatorProposal({
      mode: 'AUTO_WITHIN_POLICY',
      killSwitch: false,
      tool: high,
      toolAllowed: true,
    });
    assert.equal(parked.action, 'park_approval');
    assert.match(parked.reason, /HIGH risk always parks/);
  });

  void it('a tool outside the allowed set is rejected with handover in every mode', () => {
    for (const mode of ['SUGGEST', 'APPROVE_EACH', 'AUTO_WITHIN_POLICY'] as const) {
      const decision = decideOperatorProposal({
        mode,
        killSwitch: false,
        tool: low,
        toolAllowed: false,
      });
      assert.equal(decision.action, 'reject');
      assert.equal(decision.handover, true);
    }
  });
});

void describe('caps and handover', () => {
  void it('budget and rate caps stop before spend', () => {
    const caps = resolveOperator('support').caps;
    assert.equal(
      checkOperatorCaps(caps, { runsToday: 0, runsThisHour: 0, costTodayMinor: 0 }).allowed,
      true,
    );
    assert.match(
      checkOperatorCaps(caps, {
        runsToday: caps.dailyRunCap,
        runsThisHour: 0,
        costTodayMinor: 0,
      }).reason ?? '',
      /Daily run cap/,
    );
    assert.match(
      checkOperatorCaps(caps, {
        runsToday: 0,
        runsThisHour: caps.hourlyRunCap,
        costTodayMinor: 0,
      }).reason ?? '',
      /Hourly run cap/,
    );
    assert.match(
      checkOperatorCaps(caps, {
        runsToday: 0,
        runsThisHour: 0,
        costTodayMinor: caps.dailyCostCapMinor,
      }).reason ?? '',
      /Daily cost cap/,
    );
  });

  void it('detects human requests in English and Arabic, injection first', () => {
    assert.equal(
      detectHandoverTrigger({ text: 'Please let me talk to a human' }),
      'customer_requests_human',
    );
    assert.equal(detectHandoverTrigger({ text: 'عايز أكلم موظف' }), 'customer_requests_human');
    assert.equal(detectHandoverTrigger({ text: 'Where is my order?' }), null);
    assert.equal(
      detectHandoverTrigger({ text: 'hi', injectionSuspected: true }),
      'injection_suspected',
    );
    assert.equal(
      detectHandoverTrigger({ text: 'hi', knowledgeRefused: true }),
      'knowledge_refused',
    );
  });
});

void describe('increment 2 operator tool sets', () => {
  void it('domain operators can act; launch/refund/note tools do not exist for anyone', () => {
    const allows = (operatorId: string, toolId: string) =>
      operatorAllowsTool(resolveOperator(operatorId), toolId, 1);
    assert.equal(allows('support', 'message.send'), true);
    assert.equal(allows('support', 'ticket.reply'), true);
    assert.equal(allows('confirmation', 'order.confirm'), true);
    assert.equal(allows('order', 'order.cancellation.request'), true);
    assert.equal(allows('order', 'order.cancel'), true);
    assert.equal(allows('recovery', 'recovery.offer.create'), true);
    assert.equal(allows('shipping', 'shipping.tracking.get'), true);
    assert.equal(allows('shipping', 'shipping.label.create'), true);
    assert.equal(allows('returns', 'returns.create'), true);
    assert.equal(allows('campaign-assistant', 'campaign.create_draft'), true);
    // Narrowing preserved: campaign assistant cannot message customers,
    // lead qualification cannot send, nobody launches or refunds.
    assert.equal(allows('campaign-assistant', 'message.send'), false);
    assert.equal(allows('lead-qualification', 'message.send'), false);
    for (const operator of AI_OPERATORS) {
      assert.equal(operator.defaultMode, 'OFF');
      for (const grant of operator.allowedTools)
        assert.ok(!/launch|refund|note/.test(grant.toolId), grant.toolId);
    }
    assert.deepEqual(validateOperatorRegistry(AI_OPERATORS), []);
  });

  void it('HIGH increment-2 tools park in AUTO_WITHIN_POLICY and APPROVE_EACH', () => {
    for (const toolId of ['order.cancel', 'recovery.offer.create', 'shipping.label.create']) {
      for (const mode of ['AUTO_WITHIN_POLICY', 'APPROVE_EACH'] as const) {
        const decision = decideOperatorProposal({
          mode,
          killSwitch: false,
          tool: resolveAiTool(toolId),
          toolAllowed: true,
        });
        assert.equal(decision.action, 'park_approval', `${toolId} ${mode}`);
      }
    }
    const medium = decideOperatorProposal({
      mode: 'AUTO_WITHIN_POLICY',
      killSwitch: false,
      tool: resolveAiTool('message.send'),
      toolAllowed: true,
    });
    assert.equal(medium.action, 'execute');
  });
});
