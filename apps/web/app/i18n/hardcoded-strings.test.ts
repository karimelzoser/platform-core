import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

/*
 * Coverage gate: migrated surfaces must not regain hardcoded user-visible
 * English. Scans JSX text, user-visible attributes, literal strings rendered
 * in JSX expressions, and error/detail/message string properties in the
 * migrated files. Catalog files (messages.ts, approval-labels.ts) are the
 * allowed home for strings and are not scanned.
 *
 * Increment 8 migrated the last surfaces: MIGRATED_FILES now covers every
 * .tsx file under app/ (asserted below), so a new surface cannot ship
 * unmigrated. See docs/UX_I18N.md.
 */
const MIGRATED_FILES = [
  'app/layout.tsx',
  'app/app-shell.tsx',
  'app/page.tsx',
  'app/preview-login/page.tsx',
  'app/organizations/page.tsx',
  'app/organizations/actions.ts',
  'app/inbox/page.tsx',
  'app/customers/page.tsx',
  'app/customers/loading.tsx',
  'app/tickets/page.tsx',
  'app/tickets/create-ticket-form.tsx',
  'app/tickets/sla-policy-request-form.tsx',
  'app/tickets/sla-policy-archive-form.tsx',
  'app/tickets/actions.ts',
  'app/approvals/page.tsx',
  'app/approvals/execute-merge-form.tsx',
  'app/approvals/execute-provider-action-form.tsx',
  'app/approvals/execute-sla-policy-form.tsx',
  'app/approvals/execute-sla-policy-archive-form.tsx',
  'app/approvals/actions.ts',
  'app/i18n/language-toggle.tsx',
  'app/list-page.ts',
  // Increment 2: admin, sales, campaigns + shared approval form/state.
  'app/approval-action-form.tsx',
  'app/approval-action-state.ts',
  'app/admin/page.tsx',
  'app/admin/actions.ts',
  'app/admin/admin-format.ts',
  'app/admin/loading.tsx',
  'app/sales/page.tsx',
  'app/sales/actions.ts',
  'app/sales/pipeline-builder.tsx',
  'app/campaigns/page.tsx',
  'app/campaigns/actions.ts',
  'app/campaigns/campaign-operation.tsx',
  'app/campaigns/loading.tsx',
  // Increment 3: recovery, returns.
  'app/recovery/page.tsx',
  'app/recovery/actions.ts',
  'app/recovery/[opportunityId]/page.tsx',
  'app/returns/page.tsx',
  'app/returns/actions.ts',
  'app/returns/new/page.tsx',
  'app/returns/[requestId]/page.tsx',
  // Increment 4: governance, onboarding, developers.
  'app/governance/page.tsx',
  'app/governance/actions.ts',
  'app/governance/governance-format.ts',
  'app/governance/loading.tsx',
  'app/onboarding/page.tsx',
  'app/onboarding/actions.ts',
  'app/developers/page.tsx',
  'app/developers/actions.ts',
  'app/developers/developer-format.ts',
  'app/developers/loading.tsx',
  // Increment 5: automations, team, configuration.
  'app/automations/page.tsx',
  'app/automations/actions.ts',
  'app/automations/loading.tsx',
  'app/automations/test-run-form.tsx',
  'app/team/page.tsx',
  'app/team/actions.ts',
  'app/configuration/page.tsx',
  'app/configuration/actions.ts',
  'app/configuration/loading.tsx',
  'app/configuration/preview-form.tsx',
  // Increment 6: billing, knowledge, custom data.
  'app/billing/page.tsx',
  'app/billing/actions.ts',
  'app/billing/billing-format.ts',
  'app/billing/loading.tsx',
  'app/knowledge/page.tsx',
  'app/knowledge/actions.ts',
  'app/knowledge/knowledge-format.ts',
  'app/knowledge/loading.tsx',
  'app/custom-data/page.tsx',
  'app/custom-data/actions.ts',
  'app/custom-data/custom-data-format.ts',
  'app/custom-data/loading.tsx',
  // Increment 7: operators, settings, orders, shipping.
  'app/operators/page.tsx',
  'app/operators/actions.ts',
  'app/operators/operators-format.ts',
  'app/operators/loading.tsx',
  'app/settings/page.tsx',
  'app/settings/actions.ts',
  'app/orders/page.tsx',
  'app/orders/actions.ts',
  'app/orders/[orderId]/page.tsx',
  'app/orders/order-workflow-controls.tsx',
  'app/shipping/page.tsx',
  'app/shipping/actions.ts',
  'app/shipping/[shipmentId]/page.tsx',
  'app/shipping/routing/page.tsx',
  'app/shipping/shipping-rescue-controls.tsx',
  // Increment 8 (final): analytics, customer detail/new/bulk/import/merge,
  // inbox conversation/templates, organizations/new, segments,
  // integrations, ticket detail, placeholder, layouts, primitives.
  'app/[surface]/page.tsx',
  'app/analytics/page.tsx',
  'app/analytics/loading.tsx',
  'app/analytics/analytics-format.ts',
  'app/customers/[customerId]/page.tsx',
  'app/customers/[customerId]/suppression-form.tsx',
  'app/customers/[customerId]/suppression-actions.ts',
  'app/customers/[customerId]/segment-assignment-form.tsx',
  'app/customers/[customerId]/segment-actions.ts',
  'app/customers/[customerId]/merge/[targetCustomerId]/page.tsx',
  'app/customers/[customerId]/merge/[targetCustomerId]/merge-request-form.tsx',
  'app/customers/[customerId]/merge/[targetCustomerId]/actions.ts',
  'app/customers/new/page.tsx',
  'app/customers/new/customer-form.tsx',
  'app/customers/new/actions.ts',
  'app/customers/bulk-tag/page.tsx',
  'app/customers/bulk-tag/bulk-tag-form.tsx',
  'app/customers/bulk-tag/actions.ts',
  'app/customers/import/page.tsx',
  'app/customers/import/import-form.tsx',
  'app/customers/import/actions.ts',
  'app/customers/import/csv.ts',
  'app/inbox/[conversationId]/page.tsx',
  'app/inbox/[conversationId]/message-compose-form.tsx',
  'app/inbox/[conversationId]/actions.ts',
  'app/inbox/actions.ts',
  'app/inbox/templates/page.tsx',
  'app/inbox/templates/template-form.tsx',
  'app/inbox/templates/actions.ts',
  'app/organizations/new/page.tsx',
  'app/segments/page.tsx',
  'app/segments/create-segment-form.tsx',
  'app/segments/actions.ts',
  'app/integrations/page.tsx',
  'app/integrations/actions.ts',
  'app/integrations/connection-controls.tsx',
  'app/integrations/development-provider-action-controls.tsx',
  'app/integrations/webhook-subscription-controls.tsx',
  'app/tickets/[ticketId]/page.tsx',
  'app/tickets/[ticketId]/ticket-mutation-forms.tsx',
  'app/orders/layout.tsx',
  'app/shipping/layout.tsx',
  'app/ui-primitives.tsx',
  'app/i18n/client.tsx',
] as const;

const VISIBLE_ATTRIBUTES = new Set([
  'title',
  'placeholder',
  'aria-label',
  'label',
  'description',
  'eyebrow',
  'alt',
]);

/** Endonyms are always shown in their own language. */
const ALLOWED_TEXT = new Set(['English', 'العربية']);

/** Message keys, codes, class names, paths: not prose. */
const NON_PROSE = /^[a-z0-9\-_/:.]+$/u;
const MESSAGE_KEY = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)+$/u;
const CLASS_NAMES = /^[a-z][a-z0-9-]*( [a-z][a-z0-9-]*)*$/u;
const CODE = /^[A-Z][A-Z0-9_]*$/u;
/** IANA timezone IDs are codes, shown as-is in both languages. */
const TIMEZONE_ID = /^[A-Z][A-Za-z]+\/[A-Z][A-Za-z_]+$/u;

// Tests run from apps/web (pnpm --filter); tolerate running from repo root.
const webRoot = existsSync(join(process.cwd(), 'app', 'layout.tsx'))
  ? process.cwd()
  : join(process.cwd(), 'apps', 'web');

function isProse(text: string): boolean {
  const trimmed = text.trim();
  if (!/[A-Za-z]/u.test(trimmed)) return false;
  if (ALLOWED_TEXT.has(trimmed)) return false;
  if (
    NON_PROSE.test(trimmed) ||
    MESSAGE_KEY.test(trimmed) ||
    CLASS_NAMES.test(trimmed) ||
    CODE.test(trimmed) ||
    TIMEZONE_ID.test(trimmed)
  )
    return false;
  return true;
}

function scanFile(relativePath: string): string[] {
  const source = readFileSync(join(webRoot, relativePath), 'utf8');
  const file = ts.createSourceFile(
    relativePath,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ true,
    relativePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const findings: string[] = [];
  const report = (node: ts.Node, kind: string, text: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    findings.push(`${relativePath}:${String(line + 1)} ${kind}: ${JSON.stringify(text.trim())}`);
  };

  const parentOf = (node: ts.Node): ts.Node | undefined => (node as { parent?: ts.Node }).parent;
  const insideJsx = (node: ts.Node): boolean => {
    let current = parentOf(node);
    while (current) {
      if (
        ts.isJsxElement(current) ||
        ts.isJsxFragment(current) ||
        ts.isJsxSelfClosingElement(current)
      )
        return true;
      current = parentOf(current);
    }
    return false;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node) && isProse(node.text)) {
      report(node, 'JSX text', node.text);
    }
    if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
      const attributeName = ts.isIdentifier(node.name) ? node.name.text : node.name.name.text;
      if (VISIBLE_ATTRIBUTES.has(attributeName) && isProse(node.initializer.text)) {
        report(node, `attribute ${attributeName}`, node.initializer.text);
      }
    }
    // Literal strings rendered directly or via a condition in JSX, e.g.
    // {'Approve'} or {open ? 'Close' : 'Open'}. Call arguments such as
    // t('inbox.title') are catalog keys, not prose, and are skipped.
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      isProse(node.text) &&
      (ts.isJsxExpression(node.parent) ||
        ts.isConditionalExpression(node.parent) ||
        ts.isBinaryExpression(node.parent)) &&
      insideJsx(node)
    ) {
      report(node, 'JSX string literal', node.text);
    }
    // Server-action / loader error copy must come from the catalog too.
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      ['error', 'detail', 'message'].includes(node.name.text) &&
      ts.isStringLiteral(node.initializer) &&
      isProse(node.initializer.text)
    ) {
      report(node, `property ${node.name.text}`, node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return findings;
}

void test('migrated surfaces have no hardcoded user-visible English', () => {
  const findings = MIGRATED_FILES.flatMap((file) => scanFile(file));
  assert.deepEqual(
    findings,
    [],
    `Move these strings into app/i18n/messages.ts:\n${findings.join('\n')}`,
  );
});

void test('every .tsx surface file is covered by the gate', () => {
  const covered = new Set<string>(MIGRATED_FILES);
  const surfaces = readdirSync(join(webRoot, 'app'), { recursive: true })
    .map((entry) => String(entry).replaceAll('\\', '/'))
    .filter((entry) => entry.endsWith('.tsx'))
    .map((entry) => `app/${entry}`)
    .sort();
  assert.deepEqual(
    surfaces.filter((file) => !covered.has(file)),
    [],
    'Add new surfaces to MIGRATED_FILES after migrating them to the catalog',
  );
});
