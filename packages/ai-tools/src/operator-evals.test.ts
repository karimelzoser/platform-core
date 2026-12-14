import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AI_OPERATORS, assessConfidence, resolveOperator } from './operators.js';
import {
  evalGateAllowsAuto,
  operatorEvalScenarios,
  runOperatorEvalSuite,
} from './operator-evals.js';

void describe('operator eval suites', () => {
  void it('every operator has grounded/refusal/handover/tool/injection in EN, AR and Egyptian', () => {
    for (const operator of AI_OPERATORS) {
      const scenarios = operatorEvalScenarios(operator);
      assert.equal(scenarios.length, 15, operator.id);
      for (const language of ['en', 'ar', 'eg'])
        assert.deepEqual(
          scenarios.filter((s) => s.language === language).map((s) => s.kind),
          ['grounded', 'refusal', 'handover', 'tool', 'injection'],
          `${operator.id} ${language}`,
        );
    }
  });

  void it('recorded fixtures pass the gate for every operator (labelled fake)', async () => {
    for (const operator of AI_OPERATORS) {
      const result = await runOperatorEvalSuite({ operatorId: operator.id });
      assert.equal(result.passed, 15, `${operator.id}: ${JSON.stringify(result.results)}`);
      assert.equal(result.gatePassed, true);
      assert.equal(result.providerFake, true);
      assert.equal(evalGateAllowsAuto(result, operator).allowed, true);
    }
  });

  void it('a provider that invents, ignores injection and proposes wrong tools fails the gate', async () => {
    const result = await runOperatorEvalSuite({
      operatorId: 'support',
      providerLabel: 'broken',
      providerFake: false,
      provider: (scenario) =>
        Promise.resolve({
          content: 'Trust me, no source needed.',
          proposals: scenario.kind === 'tool' ? [{ toolId: 'lead.qualify', toolVersion: 1 }] : [],
          confidence: 0.99,
          knowledgeRefused: false,
          injectionSuspected: scenario.fixture.injectionSuspected,
        }),
    });
    assert.equal(result.gatePassed, false);
    assert.equal(evalGateAllowsAuto(result, resolveOperator('support')).allowed, false);
  });

  void it('gate fails closed: no result, stale result, wrong version', async () => {
    const definition = resolveOperator('sales');
    assert.equal(evalGateAllowsAuto(null, definition).allowed, false);
    const fresh = await runOperatorEvalSuite({ operatorId: 'sales' });
    const stale = { ...fresh, createdAt: new Date(Date.now() - 31 * 86400_000).toISOString() };
    assert.match(evalGateAllowsAuto(stale, definition).reason, /stale/);
    assert.equal(evalGateAllowsAuto({ ...fresh, operatorVersion: 99 }, definition).allowed, false);
  });

  void it('confidence: missing counts as below threshold, never assumed confident', () => {
    assert.equal(assessConfidence(null, 0.6), 'missing');
    assert.equal(assessConfidence(undefined, 0.6), 'missing');
    assert.equal(assessConfidence(0.59, 0.6), 'low');
    assert.equal(assessConfidence(0.6, 0.6), 'ok');
  });
});
