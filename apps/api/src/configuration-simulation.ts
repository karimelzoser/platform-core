import { requestFingerprint } from '@platform/command-execution';
import {
  compileConfiguration,
  diffConfiguration,
  plainKind,
  type ConfigurationKind,
  type CurrentConfigurationState,
} from './configuration-compiler.js';

/**
 * Configuration simulation (workstream 6): the exact apply-plan trace for a
 * bundle/blueprint/item set against a tenant-state snapshot, with zero
 * writes. It runs the same compiler and plain-words diff the apply path
 * uses (`compileConfiguration` / `diffConfiguration` — no forked logic),
 * then walks the compiled steps in apply order applying the same gates
 * `ConfigurationService.apply` applies, in the same order:
 *   1. validation errors block apply before anything runs;
 *   2. a bundle that is not VALIDATED/FAILED (or a deprecated blueprint)
 *      cannot be applied;
 *   3. the applier must hold every step permission (checked up front);
 *   4. apply itself is HIGH risk and needs a second person's approval,
 *      bound to the plan digest;
 *   5. steps then run in order and the first failure stops the plan —
 *      later steps are not attempted.
 * Simulation never calls a canonical command and never writes; the service
 * layer only reads current state (or takes a synthetic snapshot) to feed
 * this pure function. Same items + same snapshot + same permissions always
 * produce the same trace and trace digest.
 */

export interface ConfigurationSimulationSource {
  type: 'items' | 'bundle' | 'blueprint';
  id?: string;
  version?: number;
  status?: string;
}

export interface ConfigurationSimulationStep {
  sequence: number;
  kind: ConfigurationKind;
  label: string;
  /** Canonical command apply would call for this step. */
  action: string;
  permission: string;
  resourceKey: string;
  change: 'new' | 'changed' | 'unchanged' | 'missing';
  /** Plain-words would-change diff lines for this step. */
  lines: string[];
  /** Plain-words estimated effect if this step applied. */
  effect: string;
  status: 'would_apply' | 'would_fail' | 'not_attempted' | 'blocked';
  plain: string;
}

export interface ConfigurationSimulation {
  simulation: true;
  sideEffects: 'none';
  source: ConfigurationSimulationSource;
  compilerVersion: number;
  /** Digest of the compiled plan — the value apply approval binds. */
  planDigest: string;
  /** Digest of this whole trace (plan + snapshot + gates + step outcomes). */
  traceDigest: string;
  valid: boolean;
  canApply: boolean;
  errors: string[];
  warnings: string[];
  blockedReasons: string[];
  approval: {
    required: true;
    risk: 'HIGH';
    action: 'configuration.bundle.apply';
    permission: 'configuration.apply';
    plain: string;
  };
  permissions: { required: string[]; missing: string[] };
  steps: ConfigurationSimulationStep[];
  effects: {
    changed: number;
    created: number;
    unchanged: number;
    missing: number;
    commandsWouldRun: number;
    plain: string[];
  };
  assumptions: string[];
  summary: string;
}

function stepEffect(kind: ConfigurationKind, change: string): string {
  switch (kind) {
    case 'organization_profile':
      return change === 'unchanged'
        ? 'Organization name, language and timezone already match; applying would save the same values.'
        : 'Organization name, language and timezone would change for everyone in this organization.';
    case 'business_profile':
      return change === 'new'
        ? 'The business profile would be set for the first time and used for setup defaults.'
        : change === 'unchanged'
          ? 'The business profile already matches; applying would save the same values.'
          : 'The business profile would change; setup defaults that read it would follow the new values.';
    case 'automation_draft':
      return change === 'missing'
        ? 'This automation no longer exists, so this step would fail and applying would stop here.'
        : 'Only the automation draft would change. What is live now keeps running until someone publishes the draft (a separate approval).';
  }
}

export function simulateConfiguration(input: {
  items: unknown;
  current: CurrentConfigurationState;
  /** Permissions of the person who would apply; omit to skip the gate. */
  permissions?: readonly string[];
  source?: ConfigurationSimulationSource;
}): ConfigurationSimulation {
  const source = input.source ?? { type: 'items' as const };
  const compiled = compileConfiguration(input.items);
  const diff = diffConfiguration(compiled, input.current);

  const blockedReasons: string[] = [];
  if (compiled.errors.length > 0) {
    blockedReasons.push(
      'This setup version has problems to fix first, so it cannot be applied. Nothing would change.',
    );
  }
  if (source.type === 'bundle' && source.status !== undefined) {
    if (source.status !== 'VALIDATED' && source.status !== 'FAILED') {
      blockedReasons.push(
        source.status === 'SUPERSEDED'
          ? 'This version was applied before. Use Roll back to re-apply it; it cannot be applied directly.'
          : `This setup version is ${source.status.toLowerCase()} and cannot be applied.`,
      );
    }
  }
  if (source.type === 'blueprint' && source.status === 'DEPRECATED') {
    blockedReasons.push(
      'That blueprint version is retired, so no setup version can start from it.',
    );
  }
  const requiredPermissions = [...new Set(compiled.steps.map((step) => step.permission))].sort();
  const missingPermissions =
    input.permissions === undefined
      ? []
      : requiredPermissions.filter((permission) => !input.permissions?.includes(permission));
  if (missingPermissions.length > 0) {
    blockedReasons.push(
      `You cannot apply this setup version because you do not hold: ${missingPermissions.join(', ')}.`,
    );
  }
  const blocked = blockedReasons.length > 0;

  let stopped = false;
  const steps: ConfigurationSimulationStep[] = compiled.steps.map((step, index) => {
    const entry = diff[index];
    const change = entry?.change ?? 'unchanged';
    const label = entry?.label ?? plainKind(step.kind);
    let status: ConfigurationSimulationStep['status'];
    if (blocked) status = 'blocked';
    else if (stopped) status = 'not_attempted';
    else if (change === 'missing') {
      status = 'would_fail';
      stopped = true;
    } else status = 'would_apply';
    const plain =
      status === 'blocked'
        ? `Step ${String(step.sequence)} — ${label}: would not run until the problem above is fixed.`
        : status === 'not_attempted'
          ? `Step ${String(step.sequence)} — ${label}: would not be reached, because an earlier step stops applying.`
          : status === 'would_fail'
            ? `Step ${String(step.sequence)} — ${label}: would fail, and applying would stop here. Earlier steps would already be saved.`
            : `Step ${String(step.sequence)} — ${label}: would run ${step.action} (needs permission ${step.permission}).`;
    return {
      sequence: step.sequence,
      kind: step.kind,
      label,
      action: step.action,
      permission: step.permission,
      resourceKey: step.resourceKey,
      change,
      lines: entry?.lines ?? [],
      effect: stepEffect(step.kind, change),
      status,
      plain,
    };
  });

  const effects = {
    changed: steps.filter((step) => step.change === 'changed').length,
    created: steps.filter((step) => step.change === 'new').length,
    unchanged: steps.filter((step) => step.change === 'unchanged').length,
    missing: steps.filter((step) => step.change === 'missing').length,
    commandsWouldRun: steps.filter((step) => step.status === 'would_apply').length,
    plain: [] as string[],
  };
  effects.plain = [
    `${String(effects.changed)} setting${effects.changed === 1 ? '' : 's'} would change, ` +
      `${String(effects.created)} would be set for the first time, ` +
      `${String(effects.unchanged)} already match${effects.unchanged === 1 ? 'es' : ''}.`,
    ...(effects.missing > 0
      ? [
          `${String(effects.missing)} part${effects.missing === 1 ? '' : 's'} point${effects.missing === 1 ? 's' : ''} at something that no longer exists, so applying would stop part-way.`,
        ]
      : []),
    'No messages are sent and no outside service is contacted by these settings.',
    'Automation drafts stay drafts: nothing live changes until a draft is published separately.',
  ];

  const canApply = !blocked && effects.missing === 0;
  const summary = blocked
    ? `Preview only — nothing was changed. ${blockedReasons.join(' ')}`
    : effects.missing > 0
      ? 'Preview only — nothing was changed. Applying would stop part-way because part of this version points at something that no longer exists.'
      : `Preview only — nothing was changed. Applying would run ${String(effects.commandsWouldRun)} step${effects.commandsWouldRun === 1 ? '' : 's'} after a second person approves.`;

  const traceDigest = requestFingerprint({
    kind: 'configuration-simulation',
    compilerVersion: compiled.compilerVersion,
    planDigest: compiled.digest,
    source: source as unknown as Record<string, unknown>,
    current: input.current as unknown as Record<string, unknown>,
    permissions:
      input.permissions === undefined ? null : ([...input.permissions].sort() as unknown),
    blockedReasons,
    steps: steps.map((step) => ({
      sequence: step.sequence,
      action: step.action,
      change: step.change,
      status: step.status,
      lines: step.lines,
    })) as unknown as Record<string, unknown>[],
  } as unknown as Record<string, unknown>);

  return {
    simulation: true,
    sideEffects: 'none',
    source,
    compilerVersion: compiled.compilerVersion,
    planDigest: compiled.digest,
    traceDigest,
    valid: compiled.errors.length === 0,
    canApply,
    errors: compiled.errors,
    warnings: compiled.warnings,
    blockedReasons,
    approval: {
      required: true,
      risk: 'HIGH',
      action: 'configuration.bundle.apply',
      permission: 'configuration.apply',
      plain:
        'Applying needs approval from a second person. The approval is bound to this exact plan ' +
        '(plan digest), so a changed version can never ride an approval given for this one.' +
        (source.type === 'items'
          ? ' Save this as a setup version first; the approval binds that saved version.'
          : ''),
    },
    permissions: { required: requiredPermissions, missing: missingPermissions },
    steps,
    effects,
    assumptions: [
      'This is a preview only: nothing was saved, applied or sent.',
      'The preview compares against the current setup shown to it; if the real setup changes before applying, review the preview again.',
    ],
    summary,
  };
}

/**
 * Parses a synthetic tenant-state snapshot for simulation. Validation reuses
 * the compiler itself: the snapshot's profiles/automations are compiled as
 * configuration items, so a snapshot can never describe a state the real
 * surfaces could not hold (unknown fields, bad enums and contradictory
 * timezone/language are rejected with the compiler's plain errors).
 */
export function parseConfigurationSnapshot(raw: unknown): {
  state: CurrentConfigurationState | null;
  errors: string[];
} {
  if (raw === null || Array.isArray(raw) || typeof raw !== 'object') {
    return { state: null, errors: ['The test snapshot must be an object.'] };
  }
  const snapshot = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(snapshot).filter(
    (key) => !['businessProfile', 'organizationProfile', 'automations'].includes(key),
  );
  if (unknownKeys.length > 0) {
    return {
      state: null,
      errors: [`The test snapshot has unknown parts: ${unknownKeys.join(', ')}.`],
    };
  }
  const organization = snapshot['organizationProfile'];
  if (organization === null || Array.isArray(organization) || typeof organization !== 'object') {
    return { state: null, errors: ['The test snapshot needs an organizationProfile.'] };
  }
  const items: Record<string, unknown>[] = [
    { ...(organization as Record<string, unknown>), kind: 'organization_profile' },
  ];
  const business = snapshot['businessProfile'];
  if (business !== null && business !== undefined) {
    if (Array.isArray(business) || typeof business !== 'object') {
      return {
        state: null,
        errors: ['The test snapshot businessProfile must be an object or null.'],
      };
    }
    items.push({ ...(business as Record<string, unknown>), kind: 'business_profile' });
  }
  const automationsRaw = snapshot['automations'] ?? {};
  if (Array.isArray(automationsRaw) || typeof automationsRaw !== 'object') {
    return {
      state: null,
      errors: ['The test snapshot automations must be an object keyed by automation id.'],
    };
  }
  const missingIds: string[] = [];
  const statuses = new Map<string, string>();
  for (const [automationId, entry] of Object.entries(automationsRaw as Record<string, unknown>)) {
    if (entry === null) {
      missingIds.push(automationId);
      continue;
    }
    if (Array.isArray(entry) || typeof entry !== 'object') {
      return {
        state: null,
        errors: [`The test snapshot automation "${automationId}" must be an object or null.`],
      };
    }
    const record = entry as Record<string, unknown>;
    const extra = Object.keys(record).filter(
      (key) => !['name', 'description', 'status', 'definition'].includes(key),
    );
    if (extra.length > 0) {
      return {
        state: null,
        errors: [
          `The test snapshot automation "${automationId}" has unknown parts: ${extra.join(', ')}.`,
        ],
      };
    }
    if (typeof record['status'] !== 'string' || record['status'].trim() === '') {
      return {
        state: null,
        errors: [`The test snapshot automation "${automationId}" needs a status.`],
      };
    }
    statuses.set(automationId, record['status']);
    items.push({
      kind: 'automation_draft',
      automationId,
      name: record['name'],
      description: record['description'] ?? null,
      definition: record['definition'],
    });
  }
  const compiled = compileConfiguration(items);
  if (compiled.errors.length > 0) {
    return {
      state: null,
      errors: compiled.errors.map((error) => `Test snapshot: ${error}`),
    };
  }
  const state: CurrentConfigurationState = {
    businessProfile: null,
    // The organization item always compiles first when there are no errors.
    organizationProfile: {
      name: '',
      locale: '',
      timezone: '',
      profileOwnerMembershipId: null,
    },
    automations: {},
  };
  for (const item of compiled.items) {
    if (item.kind === 'organization_profile') {
      state.organizationProfile = {
        name: item.name,
        locale: item.locale,
        timezone: item.timezone,
        profileOwnerMembershipId: item.profileOwnerMembershipId,
      };
    } else if (item.kind === 'business_profile') {
      state.businessProfile = {
        countryCode: item.countryCode,
        currencyCode: item.currencyCode,
        timezone: item.timezone,
        locale: item.locale,
        industryCode: item.industryCode,
        customerModel: item.customerModel,
        commerceModel: item.commerceModel,
        monthlyOrderVolumeBand: item.monthlyOrderVolumeBand,
        monthlyConversationVolumeBand: item.monthlyConversationVolumeBand,
        goals: item.goals,
      };
    } else {
      state.automations[item.automationId] = {
        name: item.name,
        description: item.description,
        status: statuses.get(item.automationId) ?? 'DRAFT',
        definition: item.definition,
      };
    }
  }
  for (const automationId of missingIds) state.automations[automationId] = null;
  return { state, errors: [] };
}
