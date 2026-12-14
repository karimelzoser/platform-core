import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  BURN_ALERT_WINDOWS,
  SLO_DEFINITIONS,
  burnAlertErrorFraction,
  burnRate,
  errorBudgetFraction,
  sloDefinition,
  validateSloDefinitions,
} from './slo.js';

void test('SLO definitions cover every surface and validate clean', () => {
  assert.deepEqual(validateSloDefinitions(), []);
  assert.equal(SLO_DEFINITIONS.length, 5);
  for (const definition of SLO_DEFINITIONS) {
    assert.ok(errorBudgetFraction(definition) > 0);
    assert.ok(definition.latencyBudgetSeconds > 0);
  }
});

void test('validation rejects broken definitions', () => {
  const broken = SLO_DEFINITIONS.map((definition) =>
    definition.surface === 'api-reads'
      ? { ...definition, availabilityTarget: 1, latencyBudgetSeconds: 0 }
      : definition,
  );
  const problems = validateSloDefinitions(broken);
  assert.ok(problems.some((problem) => problem.includes('availabilityTarget')));
  assert.ok(problems.some((problem) => problem.includes('latencyBudgetSeconds')));
  assert.ok(validateSloDefinitions(SLO_DEFINITIONS.slice(1)).length > 0);
});

void test('burn rate math: on-target is 1, fast burn pages at 14.4x budget', () => {
  const api = sloDefinition('api-reads');
  assert.ok(Math.abs(errorBudgetFraction(api) - 0.001) < 1e-12);
  assert.ok(Math.abs(burnRate(api, 0.001) - 1) < 1e-9);
  assert.ok(Math.abs(burnRate(api, 0.0144) - 14.4) < 1e-9);
  assert.ok(Math.abs(burnAlertErrorFraction(api, 14.4) - 0.0144) < 1e-12);
  assert.ok(Math.abs(burnAlertErrorFraction(api, 6) - 0.006) < 1e-12);
});

void test('alerts.yml burn thresholds match the typed SLO config (no drift)', () => {
  // ops/prometheus/alerts.yml is hand-maintained YAML; this guard makes
  // slo.ts the source of truth by failing when a threshold is edited in
  // only one place. Path is relative to this package in the repo.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed repo-relative path
  const alerts = readFileSync(
    new URL('../../../ops/prometheus/alerts.yml', import.meta.url),
    'utf8',
  );
  const api = sloDefinition('api-reads');
  for (const window of BURN_ALERT_WINDOWS) {
    const threshold = burnAlertErrorFraction(api, window.burn);
    assert.ok(
      alerts.includes(`> ${threshold.toFixed(4)}`),
      `alerts.yml missing ${window.name}-burn threshold ${threshold.toFixed(4)}`,
    );
    assert.ok(alerts.includes(`[${window.longWindow}]`), `missing ${window.longWindow} window`);
    assert.ok(alerts.includes(`[${window.shortWindow}]`), `missing ${window.shortWindow} window`);
  }
  assert.ok(alerts.includes('PlatformApiErrorBudgetFastBurn'));
  assert.ok(alerts.includes('PlatformApiErrorBudgetSlowBurn'));
});
