import { expect, type Page, test } from '@playwright/test';
import {
  ADMIN_EMAIL,
  composer,
  conversation,
  expectFitsNarrowScreen,
  expectNoAccessibilityViolations,
  fillSignIn,
  newAdminContext,
  openAdminScreen,
  REPLY,
  shot,
  signInAsAdmin,
  signInAsNewUser,
} from './support';

/**
 * Accounts in a browser, against the real API: an administrator creates a user, and what the
 * administrator then does to the account is seen from the user's own browser. Only the last
 * test runs an agent turn.
 */
test.describe.configure({ mode: 'serial' });

const signInHeading = (page: Page) => page.getByRole('heading', { level: 1, name: 'Sign in' });
const choosePasswordHeading = (page: Page) => page.getByRole('heading', { level: 1, name: 'Choose your password' });
/** Fills the page that a handed-out password leads to, and submits it. */
async function replaceIssuedPassword(page: Page, issued: string, chosen: string): Promise<void> {
  await page.getByLabel('Password you were given').fill(issued);
  await page.getByLabel('New password', { exact: true }).fill(chosen);
  await page.getByLabel('Repeat the new password').fill(chosen);
  await page.getByRole('button', { name: 'Change password' }).click();
}
const issuedPassword = async (page: Page): Promise<string> => (await page.locator('[data-slot=issued-password]').innerText()).trim();
/** Chooses an action from the row's menu and confirms the dialog that explains what it does. */
async function act(admin: Page, email: string, item: string, confirm: string): Promise<void> {
  await admin.getByRole('button', { name: `Manage ${email}` }).click();
  await admin.getByRole('menuitem', { name: item }).click();
  const dialog = admin.getByRole('alertdialog');
  await expect(dialog).toContainText(email);
  await dialog.getByRole('button', { name: confirm }).click();
  await expect(dialog).toHaveCount(0);
}

test('an administrator creates a user, who signs in, changes the password, and is signed out, disabled, enabled and reset from the Users screen', async ({ page: admin, browser }) => {
  test.setTimeout(180_000);
  const email = `nora-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const row = admin.getByRole('row', { name: new RegExp(email) });
  await signInAsAdmin(admin);
  await openAdminScreen(admin, 'Users');

  // The administrator's own row offers nothing: administrators are managed on the host.
  await expect(admin.getByRole('row', { name: new RegExp(ADMIN_EMAIL) })).toContainText('Managed on the host');
  await expect(admin.getByRole('row', { name: new RegExp(ADMIN_EMAIL) }).getByRole('button')).toHaveCount(0);

  // A malformed address is refused next to the field; a good one makes the account and shows its password once.
  await admin.getByLabel('E-mail address').fill('not an address');
  await admin.getByRole('button', { name: 'Create user' }).click();
  await expect(admin.getByRole('alert')).toContainText('Enter a full e-mail address');
  await admin.getByLabel('E-mail address').fill(email);
  await admin.getByLabel('E-mail address').press('Enter');
  await expect(admin.getByRole('heading', { level: 2, name: `Account created for ${email}` })).toBeFocused();
  const firstPassword = await issuedPassword(admin);
  expect(firstPassword).toMatch(/^[\w-]{20}$/);
  await expect(row).toContainText('Active');
  await expect(row).toContainText('User');
  // The password is a disposable one of the test database, and is still kept out of the picture.
  await shot(admin, '27-admin-users', [admin.locator('[data-slot=issued-password]')]);
  await expectNoAccessibilityViolations(admin);

  // The same address again is refused, and nothing is created.
  await admin.getByLabel('E-mail address').fill(email);
  await admin.getByRole('button', { name: 'Create user' }).click();
  await expect(admin.getByRole('alert')).toHaveText('An account with that e-mail address already exists.');
  await admin.getByRole('button', { name: 'I have passed it on' }).click();
  await expect(admin.locator('[data-slot=issued-password]')).toHaveCount(0);
  // The password cannot be read again: not on the page, not from the API.
  expect(JSON.stringify(await (await admin.request.get('/api/admin/users')).json())).not.toContain(firstPassword);

  const userContext = await browser.newContext();
  const user = await userContext.newPage();
  try {
    // The user signs in at the front door and lands in the workspace, without the control center.
    await user.goto('/');
    await fillSignIn(user, email, firstPassword);
    // An administrator knows that password, so nothing opens before it is replaced: not by a reload either.
    await expect(choosePasswordHeading(user)).toBeVisible();
    await user.reload();
    await expect(choosePasswordHeading(user)).toBeVisible();
    await expect(composer(user)).toHaveCount(0);
    expect((await user.request.get('/api/chats')).status()).toBe(403);
    await expectFitsNarrowScreen(user);
    await replaceIssuedPassword(user, firstPassword, firstPassword);
    await expect(user.getByRole('alert')).toHaveText('The new password must differ from the current one.');
    const own = 'the first password nora chose';
    await replaceIssuedPassword(user, firstPassword, own);
    await expect(composer(user)).toBeVisible();
    await expect(user.getByRole('link', { name: 'Control Center' })).toHaveCount(0);
    await expectNoAccessibilityViolations(user);

    // They can change it again at any time. Mistakes are named; the dialog works from the keyboard.
    const chosen = 'a password nora chose herself';
    await user.getByRole('button', { name: `Account: ${email}` }).click();
    await user.getByRole('menuitem', { name: 'Change password' }).click();
    const dialog = user.getByRole('dialog', { name: 'Change password' });
    await expect(dialog.getByLabel('Current password')).toBeFocused();
    await dialog.getByLabel('Current password').fill(own);
    await dialog.getByLabel('New password', { exact: true }).fill('short');
    await dialog.getByLabel('Repeat the new password').fill('short');
    await dialog.getByRole('button', { name: 'Change password' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('The new password needs at least 12 characters.');
    await expectNoAccessibilityViolations(user);
    await dialog.getByLabel('New password', { exact: true }).fill(chosen);
    await dialog.getByLabel('Repeat the new password').fill(chosen);
    await dialog.getByLabel('Repeat the new password').press('Enter');
    await expect(user.getByRole('dialog', { name: 'Password changed' })).toBeVisible();
    await user.getByRole('button', { name: 'Done' }).click();

    // The administrator sees the sign-in and the session, and signs the user out everywhere.
    await admin.reload();
    await expect(row.getByRole('cell').nth(4)).toHaveText('1');
    await act(admin, email, 'Sign out everywhere', 'Sign out everywhere');
    await expect(admin.getByRole('status').filter({ hasText: 'was signed out of 1 session' })).toBeVisible();
    // With no session left there is nothing to sign out, and the menu says so.
    await admin.getByRole('button', { name: `Manage ${email}` }).click();
    await expect(admin.getByRole('menuitem', { name: 'Sign out everywhere' })).toBeDisabled();
    await admin.keyboard.press('Escape');
    // The user's next action finds the session gone: the sign-in page says why, and nothing was sent twice.
    await composer(user).fill('Say hello.');
    await user.getByRole('button', { name: 'Send message' }).click();
    await expect(signInHeading(user)).toBeVisible();
    await expect(user.getByRole('status')).toHaveText('Your session has ended. Sign in again to continue.');
    await shot(user, '28-session-ended');
    // The old password is gone, the chosen one works.
    await fillSignIn(user, email, firstPassword);
    await expect(user.getByRole('alert')).toHaveText('The e-mail address or password is not right.');
    await fillSignIn(user, email, chosen);
    await expect(composer(user)).toBeVisible();

    // Disabled: signed out at once, and the right password is refused with the usual words.
    await act(admin, email, 'Disable account', 'Disable account');
    await expect(row).toContainText('Disabled');
    await user.reload();
    await expect(signInHeading(user)).toBeVisible();
    await fillSignIn(user, email, chosen);
    await expect(user.getByRole('alert')).toHaveText('The e-mail address or password is not right.');

    // Enabled again, then reset: only the new password, shown once to the administrator, signs in.
    await act(admin, email, 'Enable account', 'Enable account');
    await expect(row).toContainText('Active');
    await act(admin, email, 'Reset password', 'Reset password');
    await expect(admin.getByRole('heading', { level: 2, name: `New password for ${email}` })).toBeFocused();
    const resetPassword = await issuedPassword(admin);
    expect(resetPassword).not.toBe(firstPassword);
    await fillSignIn(user, email, chosen);
    await expect(user.getByRole('alert')).toHaveText('The e-mail address or password is not right.');
    await fillSignIn(user, email, resetPassword);
    const last = 'the password nora chose after the reset';
    await replaceIssuedPassword(user, resetPassword, last);
    await expect(composer(user)).toBeVisible();

    // Signing out from the account menu ends it.
    await user.getByRole('button', { name: `Account: ${email}` }).click();
    await user.getByRole('menuitem', { name: 'Sign out' }).click();
    await expect(signInHeading(user)).toBeVisible();
    expect((await user.request.get('/api/chats')).status()).toBe(401);

    // Every step is in the audit log, and no password is.
    await openAdminScreen(admin, 'Limits & Security');
    const audit = admin.getByRole('group', { name: 'Audit log' });
    for (const action of ['user_created', 'user_sessions_revoked', 'user_disabled', 'user_enabled', 'user_password_reset', 'password_changed']) {
      await expect(audit.getByRole('row', { name: new RegExp(action) }).first()).toBeVisible();
    }
    for (const secret of [firstPassword, own, chosen, resetPassword, last]) await expect(audit).not.toContainText(secret);
  } finally {
    await userContext.close();
  }
});

test('an administrator limits what one account may spend: its next turn is refused with the reason, and runs once the limit is removed', async ({ page: user, browser }) => {
  test.setTimeout(240_000);
  const { email } = await signInAsNewUser(user);
  await user.goto('/');
  const adminContext = await newAdminContext(browser);
  try {
    const admin = await adminContext.newPage();
    await admin.goto('/admin');
    await openAdminScreen(admin, 'Users');
    const limits = admin.getByRole('region', { name: 'Spending limit per account' });
    const row = admin.getByRole('row', { name: new RegExp(email) });

    // Nothing chosen: refused at the fields, and nothing is saved.
    await limits.getByRole('button', { name: 'Save limit' }).click();
    await expect(limits).toContainText('Nothing was saved. Check the marked fields.');

    // Less than one turn holds back, so the account's first turn is already over it.
    await limits.getByLabel('Account').click();
    await admin.getByRole('option', { name: email }).click();
    await expect(limits.getByRole('button', { name: 'Remove limit' })).toBeDisabled();
    await limits.getByLabel('Spending limit (USD)').fill('0.01');
    await limits.getByRole('button', { name: 'Save limit' }).click();
    await expect(row).toContainText('$0.01');
    await expectNoAccessibilityViolations(admin);

    await composer(user).fill('Say hello.');
    await user.getByRole('button', { name: 'Send message' }).click();
    await expect(user.getByRole('alert')).toContainText('This account has reached the spending limit an administrator set for it, so the turn was not started.');
    await expect(conversation(user).getByText(REPLY)).toHaveCount(0);
    await expectNoAccessibilityViolations(user);

    await limits.getByRole('button', { name: 'Remove limit' }).click();
    await expect(row).not.toContainText('$0.01');
    await composer(user).fill('Say hello.');
    await user.getByRole('button', { name: 'Send message' }).click();
    await expect(conversation(user).getByText(REPLY)).toBeVisible({ timeout: 90_000 });

    await openAdminScreen(admin, 'Limits & Security');
    const audit = admin.getByRole('group', { name: 'Audit log' });
    await expect(audit.getByRole('row', { name: /user_spend_limit_changed/ })).toHaveCount(2);
  } finally {
    await adminContext.close();
  }
});
