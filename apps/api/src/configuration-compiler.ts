import { validateAutomationDefinition, type AutomationDefinition } from '@platform/automation';
import { requestFingerprint } from '@platform/command-execution';
import { z } from 'zod';

/**
 * Configuration compiler (workstream 5, first increment): pure
 * normalize -> compile -> validate -> diff over an allowlist of typed tenant
 * configuration kinds. There is no arbitrary JSON patching: an item whose
 * kind is not allowlisted, or that carries unknown fields, is a compile
 * error. A compiled plan is a list of canonical domain commands (the exact
 * actions/permissions the owning services already enforce); applying a plan
 * only ever calls those commands, never writes domain tables directly.
 *
 * Surfaces in this increment (all canonical commands are MEDIUM risk, so the
 * single HIGH bundle-apply approval is the only approval gate; surfaces whose
 * canonical command is itself HIGH/CRITICAL — returns/recovery policies, SLA
 * policies, automation publish, role templates — need an approval-delegation
 * design and are deliberately excluded until then):
 * - business_profile   -> onboarding.business_profile.update
 * - organization_profile -> identity.organization.update
 * - automation_draft   -> automation.automation.update (draft only; the live
 *   published version is untouched until the separate HIGH publish)
 */

export const CONFIGURATION_COMPILER_VERSION = 1;

export const CONFIGURATION_KINDS = [
  'business_profile',
  'organization_profile',
  'automation_draft',
] as const;
export type ConfigurationKind = (typeof CONFIGURATION_KINDS)[number];

const uuidSchema = z.guid();
const localeSchema = z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/);
const timezoneSchema = z.string().trim().min(1).max(100);

const businessProfileSchema = z
  .object({
    kind: z.literal('business_profile'),
    countryCode: z.string().regex(/^[A-Z]{2}$/),
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    timezone: timezoneSchema,
    locale: localeSchema,
    industryCode: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
    customerModel: z.enum(['B2C', 'B2B', 'HYBRID']),
    commerceModel: z.enum([
      'ECOMMERCE',
      'OMNICHANNEL',
      'SERVICES',
      'MARKETPLACE',
      'WHOLESALE',
      'HYBRID',
      'OTHER',
    ]),
    monthlyOrderVolumeBand: z.enum([
      'NONE',
      '1_100',
      '101_1000',
      '1001_5000',
      '5001_20000',
      '20000_PLUS',
    ]),
    monthlyConversationVolumeBand: z.enum([
      'NONE',
      '1_100',
      '101_1000',
      '1001_5000',
      '5001_20000',
      '20000_PLUS',
    ]),
    goals: z
      .array(
        z.enum([
          'SUPPORT_AUTOMATION',
          'ORDER_OPERATIONS',
          'RECOVERY',
          'SALES_GROWTH',
          'CAMPAIGNS',
          'SHIPPING',
          'RETURNS',
          'ANALYTICS',
          'AI_OPERATORS',
        ]),
      )
      .min(1)
      .max(10),
  })
  .strict();

const organizationProfileSchema = z
  .object({
    kind: z.literal('organization_profile'),
    name: z.string().trim().min(1).max(200),
    locale: localeSchema,
    timezone: timezoneSchema,
    // Explicit so applying a bundle can never silently clear the profile
    // owner the way an omitted field would in the canonical command.
    profileOwnerMembershipId: uuidSchema.nullable(),
  })
  .strict();

const automationDraftSchema = z
  .object({
    kind: z.literal('automation_draft'),
    automationId: uuidSchema,
    name: z.string().trim().min(1).max(240),
    description: z.string().trim().max(2000).nullable(),
    definition: z.unknown(),
  })
  .strict();

const itemSchema = z.discriminatedUnion('kind', [
  businessProfileSchema,
  organizationProfileSchema,
  automationDraftSchema,
]);

export type BusinessProfileItem = z.infer<typeof businessProfileSchema>;
export type OrganizationProfileItem = z.infer<typeof organizationProfileSchema>;
export interface AutomationDraftItem {
  kind: 'automation_draft';
  automationId: string;
  name: string;
  description: string | null;
  definition: AutomationDefinition;
}
export type ConfigurationItem = BusinessProfileItem | OrganizationProfileItem | AutomationDraftItem;

/** One canonical command in a compiled apply plan. */
export interface ConfigurationPlanStep {
  sequence: number;
  kind: ConfigurationKind;
  /** Canonical domain action, e.g. onboarding.business_profile.update. */
  action: string;
  permission: string;
  /** Stable identity of the configured thing within the bundle. */
  resourceKey: string;
  /** Exact input handed to the canonical command. */
  input: Record<string, unknown>;
}

export interface CompiledConfiguration {
  compilerVersion: number;
  items: ConfigurationItem[];
  steps: ConfigurationPlanStep[];
  errors: string[];
  warnings: string[];
  /** Digest over compiler version + normalized items + plan inputs. */
  digest: string;
}

const KIND_ORDER: Record<ConfigurationKind, number> = {
  organization_profile: 0,
  business_profile: 1,
  automation_draft: 2,
};

function resourceKey(item: ConfigurationItem): string {
  return item.kind === 'automation_draft' ? item.automationId : item.kind;
}

/**
 * Normalize raw bundle items: trim, case-fold codes, dedupe/sort goals,
 * validate automation definitions into their canonical form, and sort items
 * deterministically. Returns plain errors instead of throwing so a bundle
 * can be saved as a draft with its problems visible.
 */
export function normalizeConfigurationItems(raw: unknown): {
  items: ConfigurationItem[];
  errors: string[];
} {
  const errors: string[] = [];
  if (!Array.isArray(raw) || raw.length === 0) {
    return { items: [], errors: ['A setup version needs at least one setting.'] };
  }
  if (raw.length > 50) {
    return { items: [], errors: ['A setup version can hold at most 50 settings.'] };
  }
  const items: ConfigurationItem[] = [];
  for (const [index, entry] of raw.entries()) {
    const kind =
      entry && typeof entry === 'object' ? (entry as { kind?: unknown }).kind : undefined;
    if (typeof kind !== 'string' || !(CONFIGURATION_KINDS as readonly string[]).includes(kind)) {
      errors.push(
        `Setting ${String(index + 1)} has an unknown kind "${String(kind)}". ` +
          `Allowed kinds: ${CONFIGURATION_KINDS.join(', ')}.`,
      );
      continue;
    }
    const candidate = normalizeCandidate(entry as Record<string, unknown>);
    const parsed = itemSchema.safeParse(candidate);
    if (!parsed.success) {
      errors.push(
        `Setting ${String(index + 1)} (${kind}) is not valid: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'value'} ${issue.message}`)
          .join('; ')}`,
      );
      continue;
    }
    if (parsed.data.kind === 'automation_draft') {
      const { definition, errors: definitionErrors } = validateAutomationDefinition(
        parsed.data.definition,
      );
      if (!definition || definitionErrors.length > 0) {
        errors.push(
          `Automation "${parsed.data.name}" cannot be used yet: ${definitionErrors.join(' ')}`,
        );
        continue;
      }
      items.push({ ...parsed.data, definition });
    } else if (parsed.data.kind === 'business_profile') {
      items.push({ ...parsed.data, goals: [...new Set(parsed.data.goals)].sort() });
    } else {
      items.push(parsed.data);
    }
  }
  items.sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || resourceKey(a).localeCompare(resourceKey(b)),
  );
  return { items, errors };
}

function normalizeCandidate(entry: Record<string, unknown>): Record<string, unknown> {
  const candidate: Record<string, unknown> = { ...entry };
  for (const field of ['countryCode', 'currencyCode', 'industryCode']) {
    const value = candidate[field];
    if (typeof value === 'string') candidate[field] = value.trim().toUpperCase();
  }
  for (const field of ['name', 'timezone', 'locale', 'description']) {
    const value = candidate[field];
    if (typeof value === 'string') candidate[field] = value.trim();
  }
  if (candidate['description'] === '') candidate['description'] = null;
  return candidate;
}

/**
 * Compile normalized items into a canonical-command plan, validating
 * cross-item rules. The digest binds the exact normalized items and plan
 * inputs; bundle apply puts it in the HIGH approval input, so approving one
 * plan can never apply a changed one.
 */
export function compileConfiguration(raw: unknown): CompiledConfiguration {
  const { items, errors } = normalizeConfigurationItems(raw);
  const warnings: string[] = [];

  const seen = new Set<string>();
  for (const item of items) {
    const key = `${item.kind}:${resourceKey(item)}`;
    if (seen.has(key)) {
      errors.push(
        item.kind === 'automation_draft'
          ? `Automation "${item.name}" appears twice in this setup version.`
          : `The ${plainKind(item.kind)} appears twice in this setup version.`,
      );
    }
    seen.add(key);
  }

  const business = items.find(
    (item): item is BusinessProfileItem => item.kind === 'business_profile',
  );
  const organization = items.find(
    (item): item is OrganizationProfileItem => item.kind === 'organization_profile',
  );
  if (business && organization) {
    if (business.timezone !== organization.timezone) {
      errors.push(
        `Timezone is set to "${organization.timezone}" in the organization profile ` +
          `but "${business.timezone}" in the business profile. Make them the same.`,
      );
    }
    if (business.locale !== organization.locale) {
      errors.push(
        `Language is set to "${organization.locale}" in the organization profile ` +
          `but "${business.locale}" in the business profile. Make them the same.`,
      );
    }
  }
  for (const item of items) {
    if (item.kind === 'automation_draft') {
      warnings.push(
        `Automation "${item.name}" is saved as a draft only. ` +
          'What is live now keeps running until someone publishes the draft.',
      );
    }
  }

  const steps: ConfigurationPlanStep[] = items.map((item, index) => {
    switch (item.kind) {
      case 'organization_profile':
        return {
          sequence: index + 1,
          kind: item.kind,
          action: 'identity.organization.update',
          permission: 'organization.update',
          resourceKey: resourceKey(item),
          input: {
            name: item.name,
            locale: item.locale,
            timezone: item.timezone,
            ...(item.profileOwnerMembershipId
              ? { profileOwnerMembershipId: item.profileOwnerMembershipId }
              : {}),
          },
        };
      case 'business_profile':
        return {
          sequence: index + 1,
          kind: item.kind,
          action: 'onboarding.business_profile.update',
          permission: 'organization.update',
          resourceKey: resourceKey(item),
          input: {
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
          },
        };
      case 'automation_draft':
        return {
          sequence: index + 1,
          kind: item.kind,
          action: 'automation.automation.update',
          permission: 'automation.workflows.update',
          resourceKey: resourceKey(item),
          input: {
            automationId: item.automationId,
            name: item.name,
            ...(item.description ? { description: item.description } : {}),
            definition: item.definition as unknown as Record<string, unknown>,
          },
        };
    }
  });

  const digest = requestFingerprint({
    compilerVersion: CONFIGURATION_COMPILER_VERSION,
    items: items as unknown as Record<string, unknown>[],
    steps: steps.map((step) => ({
      action: step.action,
      resourceKey: step.resourceKey,
      input: step.input,
    })) as unknown as Record<string, unknown>[],
  } as unknown as Record<string, unknown>);

  return {
    compilerVersion: CONFIGURATION_COMPILER_VERSION,
    items,
    steps,
    errors,
    warnings,
    digest,
  };
}

/** Current tenant state for the allowlisted surfaces, read by the service. */
export interface CurrentConfigurationState {
  businessProfile: Omit<BusinessProfileItem, 'kind'> | null;
  organizationProfile: Omit<OrganizationProfileItem, 'kind'>;
  automations: Record<
    string,
    {
      name: string;
      description: string | null;
      status: string;
      definition: AutomationDefinition;
    } | null
  >;
}

export interface ConfigurationDiffEntry {
  kind: ConfigurationKind;
  label: string;
  change: 'new' | 'changed' | 'unchanged' | 'missing';
  lines: string[];
}

export function plainKind(kind: ConfigurationKind): string {
  switch (kind) {
    case 'business_profile':
      return 'business profile';
    case 'organization_profile':
      return 'organization profile';
    case 'automation_draft':
      return 'automation draft';
  }
}

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  locale: 'Language',
  timezone: 'Timezone',
  countryCode: 'Country',
  currencyCode: 'Currency',
  industryCode: 'Industry',
  customerModel: 'Customers',
  commerceModel: 'Commerce model',
  monthlyOrderVolumeBand: 'Orders per month',
  monthlyConversationVolumeBand: 'Conversations per month',
  goals: 'Goals',
};

function plainValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return 'not set';
  if (Array.isArray(value)) return value.map((entry) => plainValue(entry)).join(', ');
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    return 'not set';
  }
  const text = String(value);
  if (/^\d+_\d+$/u.test(text)) return text.replace('_', '–');
  if (/^[A-Z][A-Z0-9_]*_[A-Z0-9_]+$/u.test(text)) return text.replaceAll('_', ' ').toLowerCase();
  if (/^[A-Z]{4,}$/u.test(text)) return text.toLowerCase();
  return text;
}

function fieldLines(
  desired: Record<string, unknown>,
  current: Record<string, unknown> | null,
  fields: readonly string[],
): string[] {
  const lines: string[] = [];
  for (const field of fields) {
    const next = desired[field];
    const before = current?.[field];
    if (JSON.stringify(next ?? null) === JSON.stringify(before ?? null)) continue;
    lines.push(`${FIELD_LABELS[field] ?? field}: ${plainValue(before)} → ${plainValue(next)}`);
  }
  return lines;
}

/** Plain-words diff of a compiled bundle against current tenant state. */
export function diffConfiguration(
  compiled: CompiledConfiguration,
  current: CurrentConfigurationState,
): ConfigurationDiffEntry[] {
  return compiled.items.map((item) => {
    switch (item.kind) {
      case 'organization_profile': {
        const lines = fieldLines(
          item as unknown as Record<string, unknown>,
          current.organizationProfile as unknown as Record<string, unknown>,
          ['name', 'locale', 'timezone'],
        );
        if (
          item.profileOwnerMembershipId !== current.organizationProfile.profileOwnerMembershipId
        ) {
          lines.push(
            item.profileOwnerMembershipId
              ? 'Profile owner: a different team member'
              : 'Profile owner: cleared',
          );
        }
        return {
          kind: item.kind,
          label: 'Organization profile',
          change: lines.length > 0 ? 'changed' : 'unchanged',
          lines: lines.length > 0 ? lines : ['No change.'],
        };
      }
      case 'business_profile': {
        const fields = [
          'countryCode',
          'currencyCode',
          'timezone',
          'locale',
          'industryCode',
          'customerModel',
          'commerceModel',
          'monthlyOrderVolumeBand',
          'monthlyConversationVolumeBand',
          'goals',
        ] as const;
        if (!current.businessProfile) {
          return {
            kind: item.kind,
            label: 'Business profile',
            change: 'new',
            lines: [
              'Set for the first time:',
              ...fieldLines(item as unknown as Record<string, unknown>, null, fields),
            ],
          };
        }
        const lines = fieldLines(
          item as unknown as Record<string, unknown>,
          current.businessProfile as unknown as Record<string, unknown>,
          fields,
        );
        return {
          kind: item.kind,
          label: 'Business profile',
          change: lines.length > 0 ? 'changed' : 'unchanged',
          lines: lines.length > 0 ? lines : ['No change.'],
        };
      }
      case 'automation_draft': {
        const existing = current.automations[item.automationId];
        if (!existing) {
          return {
            kind: item.kind,
            label: `Automation "${item.name}"`,
            change: 'missing',
            lines: ['This automation no longer exists, so this part cannot be applied.'],
          };
        }
        const lines: string[] = [];
        if (item.name !== existing.name) lines.push(`Name: ${existing.name} → ${item.name}`);
        if (item.description !== existing.description) {
          lines.push(
            `Description: ${plainValue(existing.description)} → ${plainValue(item.description)}`,
          );
        }
        const beforeTrigger = existing.definition.trigger.eventType;
        const nextTrigger = item.definition.trigger.eventType;
        if (beforeTrigger !== nextTrigger) {
          lines.push(`Trigger: ${beforeTrigger} → ${nextTrigger}`);
        }
        if (
          JSON.stringify(item.definition) !== JSON.stringify(existing.definition) &&
          beforeTrigger === nextTrigger
        ) {
          lines.push('Steps change (same trigger).');
        }
        lines.push('Draft only — what is live now keeps running until published.');
        return {
          kind: item.kind,
          label: `Automation "${item.name}"`,
          change: lines.length > 1 ? 'changed' : 'unchanged',
          lines,
        };
      }
    }
  });
}

/**
 * Rollback is a forward apply of a previous bundle's compiled plan through
 * the same canonical commands — history is never rewritten. Kinds present in
 * the currently applied bundle but absent from the rollback target stay as
 * they are; that is stated plainly instead of pretending removal happened.
 */
export function buildRollbackPlan(input: {
  targetItems: unknown;
  currentlyAppliedItems: readonly ConfigurationItem[] | null;
  current: CurrentConfigurationState;
}): {
  compiled: CompiledConfiguration;
  diff: ConfigurationDiffEntry[];
  notes: string[];
} {
  const compiled = compileConfiguration(input.targetItems);
  const notes: string[] = [];
  if (input.currentlyAppliedItems) {
    const targetKeys = new Set(compiled.items.map((item) => `${item.kind}:${resourceKey(item)}`));
    for (const item of input.currentlyAppliedItems) {
      if (!targetKeys.has(`${item.kind}:${resourceKey(item)}`)) {
        notes.push(
          item.kind === 'automation_draft'
            ? `Automation "${item.name}" is not in the version you are rolling back to, ` +
                'so its draft stays as it is.'
            : `The ${plainKind(item.kind)} is not in the version you are rolling back to, ` +
                'so it stays as it is.',
        );
      }
    }
  }
  return { compiled, diff: diffConfiguration(compiled, input.current), notes };
}
