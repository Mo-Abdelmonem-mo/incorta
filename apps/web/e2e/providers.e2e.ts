import { expect, type Locator, type Page, test } from '@playwright/test';
import { expectNoAccessibilityViolations, shot, signInAsAdmin } from './support';

/**
 * Providers & API Keys in a browser, against the real API. No model and no provider is asked
 * anything: the credential is a synthetic value, and the test never starts a connection test.
 *
 * The browser-test API must name its stand-ins as the application's provider destinations
 * (`startApi(config, runner, port, STAND_INS)`), because a synthetic credential is refused by
 * an application wired to the real providers.
 */
test.describe.configure({ mode: 'serial' });

/** Synthetic. It must appear nowhere on the page once it has been sent. */
const KEY = `canary-browser-stored-key-${crypto.randomUUID()}`;

const section = (page: Page, name: string): Locator => page.getByRole('region', { name, exact: true });
const pageHoldsKey = async (page: Page): Promise<boolean> =>
  (await page.content()).includes(KEY) ||
  (await page.evaluate((key) => [...document.querySelectorAll('input, textarea')].some((field) => (field as HTMLInputElement).value.includes(key)), KEY));

test('an administrator stores a provider credential, sees only its fingerprint, and revokes it', async ({ page }) => {
  await signInAsAdmin(page);
  try {
    await page.getByRole('navigation', { name: 'Control Center' }).getByRole('link', { name: 'Providers & API Keys' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Providers & API Keys' })).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/providers$/);
    await expect(section(page, 'Fixed on the server')).toContainText('the allowed destinations cannot be widened');
    await expect(section(page, 'Fixed on the server')).toContainText('Spending limits are set on the host');

    // The environment key of the test server is in effect for Anthropic; OpenAI has none.
    const anthropic = section(page, 'Anthropic');
    const openai = section(page, 'OpenAI');
    await expect(anthropic.locator('[data-slot=credential-source]')).toHaveText('The key from the server environment');
    await expect(openai.locator('[data-slot=credential-source]')).toContainText('None');
    await expect(openai.locator('[data-slot=stored-credential]')).toHaveText('None');
    await expect(openai.getByRole('button', { name: 'Test connection to OpenAI' })).toBeDisabled();
    await expectNoAccessibilityViolations(page);

    // A value that is not shaped like a key is refused next to the field, and nothing is sent.
    const field = openai.getByLabel('Credential for OpenAI');
    await expect(field).toHaveAttribute('type', 'password');
    await expect(field).toHaveAttribute('autocomplete', 'new-password');
    await field.fill('too short');
    await openai.getByRole('button', { name: 'Store credential of OpenAI' }).click();
    await expect(openai.getByRole('alert')).toContainText('no spaces');

    await field.fill(KEY);
    await openai.getByRole('button', { name: 'Store credential of OpenAI' }).click();
    await expect(openai.getByRole('status').filter({ hasText: 'was stored, fingerprint' })).toBeVisible();
    await expect(openai.locator('[data-slot=stored-credential]')).toHaveText(/^Fingerprint [0-9a-f]{8}, set /);
    await expect(openai.locator('[data-slot=credential-source]')).toHaveText('The credential stored here');
    // The field is empty again and the value is nowhere in the page, nor in what the API lists.
    await expect(openai.getByLabel('New credential for OpenAI')).toHaveValue('');
    expect(await pageHoldsKey(page)).toBe(false);
    expect(await (await page.request.get('/api/admin/providers')).text()).not.toContain(KEY);
    expect(await (await page.request.get('/api/admin/audit')).text()).not.toContain(KEY);
    await shot(page, '31-admin-providers');
    await expectNoAccessibilityViolations(page);

    // After a reload the page still knows only the fingerprint.
    await page.reload();
    await expect(section(page, 'OpenAI').locator('[data-slot=stored-credential]')).toHaveText(/^Fingerprint [0-9a-f]{8}, set /);
    expect(await pageHoldsKey(page)).toBe(false);

    // A phone-sized window: nothing is wider than the page.
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(section(page, 'OpenAI').getByRole('button', { name: 'Replace credential of OpenAI' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await expectNoAccessibilityViolations(page);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Revoking asks first, says what it does not do, and leaves OpenAI without a key.
    await section(page, 'OpenAI').getByRole('button', { name: 'Revoke stored credential of OpenAI' }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText('does not cancel the key at the provider');
    await dialog.getByRole('button', { name: 'Revoke credential' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(section(page, 'OpenAI').locator('[data-slot=stored-credential]')).toHaveText('None');
    await expect(section(page, 'OpenAI').locator('[data-slot=credential-source]')).toContainText('None');
  } finally {
    // Leaves no stored credential behind for the other browser tests, whatever happened above.
    await page.request.delete('/api/admin/providers/openai/credential');
  }
});
