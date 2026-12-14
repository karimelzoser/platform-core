import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  BillingError,
  PLAN_CATALOG,
  addMonths,
  assertInvoiceTransition,
  assertSubscriptionTransition,
  buildInvoiceDraft,
  calendarMonthPeriod,
  evaluateQuota,
  invoiceNumber,
  minorToMajorDecimal,
  planQuota,
  quotaWarningDedupeKey,
  resolvePlan,
  rollPeriodForward,
  sumInvoiceLines,
  type MeterQuota,
} from './core.js';

function meter(overrides: Partial<MeterQuota> = {}): MeterQuota {
  return {
    meterKey: 'ai.operator.run',
    unit: 'run',
    labelEn: 'AI operator runs',
    labelAr: 'تشغيلات',
    includedQuantity: 200,
    overagePriceMinor: 5,
    policy: 'hard_stop',
    ...overrides,
  };
}

void describe('plan catalog', () => {
  void it('resolves known plans and rejects unknown ones', () => {
    assert.equal(resolvePlan('growth').priceMinor, 14900);
    assert.throws(
      () => resolvePlan('enterprise'),
      (error: unknown) => error instanceof BillingError && error.code === 'unknown_plan',
    );
  });

  void it('every plan prices quotas in the plan currency with integer minor units', () => {
    for (const plan of PLAN_CATALOG) {
      assert.ok(Number.isInteger(plan.priceMinor) && plan.priceMinor > 0);
      assert.match(plan.currency, /^[A-Z]{3}$/);
      const keys = plan.quotas.map((entry) => entry.meterKey);
      assert.equal(new Set(keys).size, keys.length, `${plan.key} meter keys unique`);
      for (const entry of plan.quotas)
        assert.ok(entry.overagePriceMinor === null || Number.isInteger(entry.overagePriceMinor));
    }
  });
});

void describe('quota evaluation', () => {
  void it('allows usage inside the included quantity', () => {
    const decision = evaluateQuota(meter(), 150, 10);
    assert.equal(decision.allowed, true);
    assert.equal(decision.state, 'within');
    assert.equal(decision.overageQuantity, 0);
    assert.equal(decision.percentUsed, 80);
    assert.deepEqual(decision.warningsCrossed, [80]);
  });

  void it('hard-stops a request that would pass the included quantity', () => {
    const decision = evaluateQuota(meter(), 199, 2);
    assert.equal(decision.allowed, false);
    assert.equal(decision.state, 'blocked');
    assert.equal(decision.overageQuantity, 1);
    assert.deepEqual(decision.warningsCrossed, [100]);
  });

  void it('hard-stops at exactly the limit once the period is full', () => {
    const decision = evaluateQuota(meter(), 200, 1);
    assert.equal(decision.allowed, false);
    assert.deepEqual(decision.warningsCrossed, []);
  });

  void it('allows overage with the overage quantity recorded', () => {
    const decision = evaluateQuota(meter({ policy: 'allow_overage' }), 250, 10);
    assert.equal(decision.allowed, true);
    assert.equal(decision.state, 'overage');
    assert.equal(decision.overageQuantity, 60);
    assert.equal(decision.percentUsed, 130);
  });

  void it('crosses both warnings in one large request', () => {
    const decision = evaluateQuota(meter({ policy: 'allow_overage' }), 0, 500);
    assert.deepEqual(decision.warningsCrossed, [80, 100]);
  });

  void it('unlimited quotas never block and never warn', () => {
    const decision = evaluateQuota(meter({ includedQuantity: null }), 999999, 1);
    assert.equal(decision.allowed, true);
    assert.equal(decision.percentUsed, null);
    assert.deepEqual(decision.warningsCrossed, []);
  });

  void it('rejects non-positive quantities', () => {
    assert.throws(() => evaluateQuota(meter(), 0, 0), BillingError);
  });

  void it('warning dedupe keys are deterministic per meter, period and threshold', () => {
    const start = new Date('2026-12-01T00:00:00.000Z');
    assert.equal(
      quotaWarningDedupeKey('ai.operator.run', start, 80),
      quotaWarningDedupeKey('ai.operator.run', new Date(start), 80),
    );
    assert.notEqual(
      quotaWarningDedupeKey('ai.operator.run', start, 80),
      quotaWarningDedupeKey('ai.operator.run', start, 100),
    );
  });
});

void describe('state machines', () => {
  void it('accepts the documented subscription transitions', () => {
    assertSubscriptionTransition('trial', 'active');
    assertSubscriptionTransition('active', 'past_due');
    assertSubscriptionTransition('past_due', 'active');
    assertSubscriptionTransition('active', 'cancelled');
    assertSubscriptionTransition('cancelled', 'active');
    assertSubscriptionTransition('active', 'active');
  });

  void it('rejects invalid subscription transitions', () => {
    for (const [from, to] of [
      ['cancelled', 'trial'],
      ['cancelled', 'past_due'],
      ['trial', 'past_due'],
      ['active', 'trial'],
    ] as const)
      assert.throws(
        () => {
          assertSubscriptionTransition(from, to);
        },
        (error: unknown) => error instanceof BillingError && error.code === 'invalid_transition',
      );
  });

  void it('accepts draft -> issued -> paid and void paths only', () => {
    assertInvoiceTransition('draft', 'issued');
    assertInvoiceTransition('issued', 'paid');
    assertInvoiceTransition('draft', 'void');
    assertInvoiceTransition('issued', 'void');
    for (const [from, to] of [
      ['draft', 'paid'],
      ['paid', 'void'],
      ['void', 'issued'],
      ['paid', 'issued'],
    ] as const)
      assert.throws(() => {
        assertInvoiceTransition(from, to);
      }, BillingError);
  });
});

void describe('periods', () => {
  void it('calendar month period contains now in UTC', () => {
    const { start, end } = calendarMonthPeriod(new Date('2026-12-14T08:00:00.000Z'));
    assert.equal(start.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(end.toISOString(), '2027-01-01T00:00:00.000Z');
  });

  void it('addMonths clamps to the end of shorter months', () => {
    assert.equal(
      addMonths(new Date('2027-01-31T00:00:00.000Z'), 1).toISOString(),
      '2027-02-28T00:00:00.000Z',
    );
  });

  void it('rolls an untouched period forward to contain now', () => {
    const rolled = rollPeriodForward(
      new Date('2026-09-15T00:00:00.000Z'),
      new Date('2026-10-15T00:00:00.000Z'),
      1,
      new Date('2026-12-14T00:00:00.000Z'),
    );
    assert.equal(rolled.start.toISOString(), '2026-11-15T00:00:00.000Z');
    assert.equal(rolled.end.toISOString(), '2026-12-15T00:00:00.000Z');
  });
});

void describe('invoice math', () => {
  void it('plan fee plus exact overage lines in minor units', () => {
    const plan = resolvePlan('starter');
    const draft = buildInvoiceDraft({
      plan,
      subscriptionStatus: 'active',
      usageByMeter: {
        'ai.operator.run': 200, // exactly included: no line
        'ai.tool.call': 1250, // 250 over x 1 minor
        'campaigns.recipient.queued': 900, // inside quota
        'automation.run': 700, // 200 over x 1 minor
      },
    });
    assert.equal(draft.currency, 'USD');
    assert.equal(draft.lines.length, 3);
    assert.equal(draft.totalMinor, 4900 + 250 + 200);
    const toolLine = draft.lines.find((line) => line.meterKey === 'ai.tool.call');
    assert.ok(toolLine);
    assert.equal(toolLine.quantity, 250);
    assert.equal(toolLine.amountMinor, 250);
  });

  void it('trial waives the plan fee but still charges overage', () => {
    const draft = buildInvoiceDraft({
      plan: resolvePlan('starter'),
      subscriptionStatus: 'trial',
      usageByMeter: { 'ai.tool.call': 1100 },
    });
    assert.equal(draft.lines[0]?.amountMinor, 0);
    assert.match(draft.lines[0]?.description ?? '', /trial/);
    assert.equal(draft.totalMinor, 100);
  });

  void it('no usage means only the plan fee line', () => {
    const draft = buildInvoiceDraft({
      plan: resolvePlan('growth'),
      subscriptionStatus: 'active',
      usageByMeter: {},
    });
    assert.equal(draft.lines.length, 1);
    assert.equal(draft.totalMinor, 14900);
  });

  void it('never mixes currencies in one invoice total', () => {
    assert.throws(
      () =>
        sumInvoiceLines(
          [
            {
              kind: 'plan_fee',
              meterKey: null,
              description: 'fee',
              quantity: 1,
              unitPriceMinor: 100,
              amountMinor: 100,
              currency: 'EUR',
            },
          ],
          'USD',
        ),
      (error: unknown) => error instanceof BillingError && error.code === 'currency_mismatch',
    );
  });

  void it('invoice numbers are padded and validated', () => {
    assert.equal(invoiceNumber(1), 'INV-000001');
    assert.equal(invoiceNumber(1234567), 'INV-1234567');
    assert.throws(() => invoiceNumber(0), BillingError);
  });

  void it('minor to major decimal is exact', () => {
    assert.equal(minorToMajorDecimal(0), '0.00');
    assert.equal(minorToMajorDecimal(5), '0.05');
    assert.equal(minorToMajorDecimal(12345), '123.45');
    assert.equal(minorToMajorDecimal(100000), '1000.00');
    assert.throws(() => minorToMajorDecimal(1.5), BillingError);
  });

  void it('starter hard-stops operator runs, growth allows overage', () => {
    assert.equal(planQuota(resolvePlan('starter'), 'ai.operator.run')?.policy, 'hard_stop');
    assert.equal(planQuota(resolvePlan('growth'), 'ai.operator.run')?.policy, 'allow_overage');
    assert.equal(planQuota(resolvePlan('starter'), 'knowledge.search'), undefined);
  });
});
