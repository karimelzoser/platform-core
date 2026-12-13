import { expect, test, type Page, type TestInfo } from '@playwright/test';

const owner = requiredEnvironment('PREVIEW_E2E_OWNER_USERNAME');
const ownerPassword = requiredEnvironment('PREVIEW_E2E_OWNER_PASSWORD');

test.describe.configure({ mode: 'serial' });

test.describe('Campaigns disposable development preview', () => {
  test('freezes a consent-aware audience and schedules with responsive RTL evidence', async ({
    browser,
  }, testInfo) => {
    testInfo.setTimeout(180_000);
    requireDisposablePreview();
    const consoleErrors: string[] = [];
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const page = await context.newPage();
    monitorBrowserErrors(page, consoleErrors);

    await login(page);
    const stamp = Date.now().toString(36);
    const customerId = await createCustomer(
      page,
      `Campaigns E2E ${stamp}`,
      `campaigns-${stamp}@example.test`,
    );

    await page.goto('/campaigns');
    await expect(page.getByRole('heading', { name: 'Campaigns', exact: true })).toBeVisible();

    const audienceCard = surfaceCardByHeading(page, 'Create an audience');
    await audienceCard.getByLabel('Audience name').fill(`E2E audience ${stamp}`);
    await audienceCard
      .getByLabel('CRM customer IDs (optional, comma or space separated)')
      .fill(customerId);
    await audienceCard.getByRole('button', { name: 'Create audience' }).click();
    await expect(campaignsNotice(page)).toHaveText('Campaign audience created.');

    const draftCard = surfaceCardByHeading(page, 'Draft a campaign');
    await draftCard.getByLabel('Campaign name').fill(`E2E campaign ${stamp}`);
    await draftCard
      .getByLabel('Audience', { exact: true })
      .selectOption({ label: `E2E audience ${stamp}` });
    await draftCard.getByLabel('Channel', { exact: true }).selectOption('EMAIL');
    await draftCard.getByLabel('Message', { exact: true }).fill('Browser acceptance campaign.');
    await draftCard.getByRole('button', { name: 'Create draft' }).click();
    await expect(campaignsNotice(page)).toHaveText('Campaign draft created.');

    const campaignCard = page
      .locator('.identity-member-card')
      .filter({ hasText: `E2E campaign ${stamp}` })
      .first();
    await expect(campaignCard).toContainText('DRAFT');
    const launchTime = new Date(Date.now() + 60 * 60 * 1000);
    const localValue = new Date(launchTime.getTime() - launchTime.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
    await campaignCard.getByLabel('Launch time').fill(localValue);
    await campaignCard.getByRole('button', { name: 'Freeze audience & schedule' }).click();
    await expect(campaignsNotice(page)).toHaveText('Audience frozen and campaign scheduled.');

    const scheduledCard = page
      .locator('.identity-member-card')
      .filter({ hasText: `E2E campaign ${stamp}` })
      .first();
    await expect(scheduledCard).toContainText('SCHEDULED');
    // The browser-created customer has no verified opt-in, so the frozen
    // snapshot must exclude them instead of treating unknown as consent.
    await expect(scheduledCard).toContainText('0/1 eligible');
    await expect(scheduledCard).toContainText('1 excluded');

    await assertResponsiveAndRtl(page, testInfo);
    await context.close();
    expect(consoleErrors, `Unexpected browser errors:\n${consoleErrors.join('\n')}`).toEqual([]);
  });
});

function campaignsNotice(page: Page) {
  return page.locator('.identity-notice[role="status"]');
}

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

function surfaceCardByHeading(page: Page, heading: string) {
  return page
    .getByRole('heading', { name: heading, exact: true })
    .locator(
      'xpath=ancestor::section[contains(concat(" ", normalize-space(@class), " "), " ds-card ")][1]',
    );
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

async function createCustomer(page: Page, displayName: string, email: string): Promise<string> {
  await page.goto('/customers/new');
  await page.getByLabel('Display name').fill(displayName);
  await page.getByLabel('Email').fill(email);
  await Promise.all([
    page.waitForURL(/\/customers\/[0-9a-f-]{36}$/),
    page.getByRole('button', { name: 'Create customer' }).click(),
  ]);
  const customerId = page.url().match(/\/customers\/([0-9a-f-]{36})$/i)?.[1];
  if (!customerId) throw new Error('Customer creation did not return a canonical customer ID.');
  return customerId;
}

async function assertResponsiveAndRtl(page: Page, testInfo: TestInfo) {
  await page.goto('/campaigns');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: 'Campaigns', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'العربية · RTL' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar');
  const screenshot = testInfo.outputPath('campaigns-mobile-rtl.png');
  await page.screenshot({ path: screenshot, fullPage: true });
  await testInfo.attach('campaigns-mobile-rtl', { path: screenshot, contentType: 'image/png' });
  await page.getByRole('button', { name: 'English · LTR' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
}
