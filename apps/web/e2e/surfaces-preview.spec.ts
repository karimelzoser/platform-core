import { expect, test, type Page } from '@playwright/test';

/*
 * Critical-surface smoke for the workstreams that landed after the original
 * preview journeys (inbox, approvals, automations, configuration, knowledge,
 * operators, custom-data, analytics, billing, developers, admin, governance)
 * plus the app shell and the Arabic toggle. Read-only on purpose: it proves
 * each surface renders for a signed-in owner with no browser errors and that
 * the shell navigation reaches it; mutation flows stay in their dedicated
 * domain specs. Runs only against the disposable preview, like every spec in
 * this directory. See docs/RELEASE_ACCEPTANCE.md for the live-stack needs.
 */

const owner = requiredEnvironment('PREVIEW_E2E_OWNER_USERNAME');
const ownerPassword = requiredEnvironment('PREVIEW_E2E_OWNER_PASSWORD');

const SURFACES: ReadonlyArray<{ path: string; heading: string; navLabel?: string }> = [
  { path: '/inbox', heading: 'Inbox', navLabel: 'Inbox' },
  { path: '/approvals', heading: 'Approvals', navLabel: 'Approvals' },
  { path: '/automations', heading: 'Automations', navLabel: 'Automations' },
  { path: '/configuration', heading: 'Setup versions', navLabel: 'Setup versions' },
  { path: '/knowledge', heading: 'Knowledge', navLabel: 'Knowledge' },
  { path: '/operators', heading: 'AI operators', navLabel: 'AI operators' },
  { path: '/custom-data', heading: 'Your lists', navLabel: 'Custom data' },
  { path: '/analytics', heading: 'Your numbers', navLabel: 'Analytics' },
  { path: '/billing', heading: 'Plan, usage and invoices', navLabel: 'Billing' },
  { path: '/developers', heading: 'API keys and webhooks', navLabel: 'Developers' },
  // Admin/governance nav links are permission-gated; the preview owner holds
  // both permissions, but assert the page itself rather than the nav entry.
  { path: '/admin', heading: 'Control center' },
  { path: '/governance', heading: 'Your data, under your control' },
];

test.describe.configure({ mode: 'serial' });

test.describe('Platform surfaces disposable development preview', () => {
  test('shell reaches every critical surface with no browser errors', async ({ browser }) => {
    test.setTimeout(240_000);
    requireDisposablePreview();
    const consoleErrors: string[] = [];
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();
    monitorBrowserErrors(page, consoleErrors);

    await login(page);

    // App shell: primary navigation, sign-out and the language toggle exist.
    const nav = page.getByRole('navigation', { name: 'Primary' });
    await expect(nav).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign out' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'العربية' })).toBeVisible();

    for (const surface of SURFACES) {
      if (surface.navLabel) {
        await nav.getByRole('link', { name: surface.navLabel, exact: true }).click();
        await page.waitForURL(new RegExp(`${surface.path}$`));
      } else {
        await page.goto(surface.path);
      }
      await expect(
        page.getByRole('heading', { name: surface.heading, exact: true }),
        `${surface.path} heading`,
      ).toBeVisible();
      // No surface may ask the operator to paste an approval ID.
      await expect(page.locator('body')).not.toContainText(/approval id/iu);
    }

    await context.close();
    expect(consoleErrors, `Unexpected browser errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  });

  test('Arabic toggle flips direction and copy, then back, on mobile too', async ({ browser }) => {
    test.setTimeout(180_000);
    requireDisposablePreview();
    const consoleErrors: string[] = [];
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    monitorBrowserErrors(page, consoleErrors);

    await login(page);
    await page.goto('/inbox');
    await expect(page.getByRole('heading', { name: 'Inbox', exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');

    await page.getByRole('button', { name: 'العربية' }).click();
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
    await expect(page.getByRole('heading', { name: 'الوارد', exact: true })).toBeVisible();

    // The choice survives navigation to another bilingual surface.
    await page.goto('/approvals');
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByRole('heading', { name: 'الموافقات', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'English' }).click();
    await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading', { name: 'Approvals', exact: true })).toBeVisible();

    await context.close();
    expect(consoleErrors, `Unexpected browser errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  });
});

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for the disposable preview E2E suite.`);
  return value;
}

function requireDisposablePreview() {
  if (process.env.PREVIEW_E2E !== '1')
    throw new Error(
      'PREVIEW_E2E=1 is required; this suite must run only against the disposable preview.',
    );
  const url = new URL(process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3000');
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !isLoopbackHost(url.hostname))
    throw new Error('The disposable preview E2E suite accepts only a loopback base URL.');
}

function isLoopbackHost(hostname: string) {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function monitorBrowserErrors(page: Page, errors: string[]) {
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
}

async function login(page: Page) {
  await page.goto('/preview-login');
  await page.getByLabel('Username').fill(owner);
  await page.getByLabel('Password').fill(ownerPassword);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await Promise.race([
    page.waitForURL(/\/customers$/, { waitUntil: 'domcontentloaded' }),
    page
      .getByRole('alert')
      .waitFor({ state: 'visible' })
      .then(async () => {
        const message = (await page.getByRole('alert').textContent()) ?? 'no error text';
        throw new Error(`Preview login failed: ${message}`);
      }),
  ]);
}
