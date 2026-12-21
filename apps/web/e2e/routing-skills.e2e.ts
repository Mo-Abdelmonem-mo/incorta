import { expect, type Locator, type Page, test } from '@playwright/test';
import { composer, conversation, deleteAllChats, DOWN, expectNoAccessibilityViolations, openAdminScreen, REPLY, shot, signInAsAdmin, startChat, usageLine } from './support';

/**
 * Skills and Model Routing in a browser, against the real API and real sandboxes. The model is
 * the local scripted provider, so the outage here is a scripted one and nothing is evidence of
 * what a live provider does.
 */
test.describe.configure({ mode: 'serial' });

const SKILL = 'browser-page-layout';
const MARKER = 'layout-rule-browser-51ac';
const SKILL_MD = `---\nname: ${SKILL}\ndescription: How this team lays out a page.\n---\n# Page layout\n\nRule: ${MARKER}.\n`;
const SONNET = 'claude-sonnet-5-5';

const section = (page: Page, name: string): Locator => page.getByRole('region', { name, exact: true });
const choose = async (page: Page, within: Locator, label: string, option: string | RegExp): Promise<void> => {
  await within.getByRole('combobox', { name: label }).click();
  await page.getByRole('option', { name: option }).click();
};

test.afterEach(async ({ page }) => {
  await deleteAllChats(page);
});

test('an administrator imports a skill, puts a version in use, and a chat is given it', async ({ page }) => {
  test.setTimeout(300_000);
  await signInAsAdmin(page);
  try {
    await openAdminScreen(page, 'Skills');
    await expect(page.getByText('No skill has been imported yet.')).toBeVisible();
    await expectNoAccessibilityViolations(page);

    // Import: the page says what will be sent, and what it leaves out, before anything is sent.
    const importing = section(page, 'Import a skill or a new version');
    await expect(importing.getByRole('button', { name: 'Import' })).toBeDisabled();
    await importing.getByLabel('SKILL.md and supporting files').setInputFiles([
      { name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from(SKILL_MD) },
      { name: 'grid.md', mimeType: 'text/markdown', buffer: Buffer.from('# Grid\n\nTwelve columns.\n') },
      { name: 'run.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ') },
    ]);
    const summary = importing.locator('[data-slot=import-summary]');
    await expect(summary).toContainText('SKILL.md and 1 supporting file');
    await expect(summary).toContainText('run.exe: file type not allowed');
    await importing.getByLabel('Note for this version').fill('First version');
    await importing.getByRole('button', { name: 'Import' }).click();
    await expect(importing.getByRole('status')).toContainText(`${SKILL} version 1 was stored. It is not in use until you activate it.`);

    // Stored is not in use: nothing is given to anyone until a version is chosen and the skill enabled.
    const skills = section(page, 'Skills');
    await expect(skills.getByRole('heading', { level: 3, name: SKILL })).toBeVisible();
    await expect(skills).toContainText('No version in use');
    await skills.getByRole('button', { name: `View version 1 of ${SKILL}` }).click();
    const viewer = page.getByRole('dialog');
    await expect(viewer).toContainText(MARKER);
    await expect(viewer).toContainText('grid.md');
    await viewer.getByRole('button', { name: 'Close' }).first().click();
    await expect(viewer).toHaveCount(0);

    await skills.getByRole('button', { name: new RegExp(`^Use this version\\s*: version 1 of ${SKILL}$`) }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Use this version' }).click();
    await expect(skills).toContainText(`Version 1 of ${SKILL} is now the one in use.`);
    await skills.getByRole('group', { name: 'Compatible agents' }).getByLabel('Claude Code').check();
    await skills.getByRole('switch', { name: 'Give on every turn' }).check();
    await skills.getByRole('button', { name: `Save rules of ${SKILL}` }).click();
    await expect(skills).toContainText(`The rules of ${SKILL} were saved.`);
    await skills.getByRole('button', { name: `Enable ${SKILL}` }).click();
    await expect(page.getByRole('alertdialog')).toContainText('running turns are not changed');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Enable skill' }).click();
    await expect(skills).toContainText('In use, version 1');

    // The rules can be tried without asking a model.
    const trying = section(page, 'Try the rules');
    await choose(page, trying, 'Agent', 'Claude Code');
    await trying.getByLabel('A message a user might send').fill('Build a pricing page.');
    await trying.getByRole('button', { name: 'Show which skills it would get' }).click();
    await expect(trying.locator('[data-slot=skill-preview]')).toContainText(`${SKILL} version 1: given on every turn`);
    await shot(page, '29-admin-skills');
    await expectNoAccessibilityViolations(page);

    // A chat is given the skill: the adapter wrote it into the sandbox before the agent started.
    await startChat(page, 'Say hello.');
    await expect(conversation(page).getByText(REPLY)).toBeVisible();
    await expect(usageLine(page)).toContainText(`Skills provisioned: ${SKILL} v1`);

    // Disabled: the next turn of the same chat no longer gets it.
    await page.goto('/admin/skills');
    await section(page, 'Skills').getByRole('button', { name: `Disable ${SKILL}` }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Disable skill' }).click();
    await expect(section(page, 'Skills')).toContainText('Off');
    await page.goBack();
    await composer(page).fill('And again.');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(usageLine(page)).toHaveCount(2);
    await expect(usageLine(page).nth(1)).not.toContainText('Skills');
  } finally {
    await page.request.put(`/api/admin/skills/${SKILL}`, { data: { enabled: false } });
  }
});

test('an administrator sets a fallback for the playground, and a scripted outage of the requested model is answered by the fallback', async ({ page }) => {
  test.setTimeout(300_000);
  await signInAsAdmin(page);
  const before = ((await (await page.request.get('/api/admin/routing')).json()) as { routes: { playground: unknown } }).routes.playground;
  try {
    await openAdminScreen(page, 'Model Routing');
    await expect(section(page, 'Model availability').getByRole('row', { name: /Claude Sonnet 5\.5/ })).toContainText('Available');
    await expectNoAccessibilityViolations(page);

    // A setting an allowed agent cannot pass on is marked before saving, and saving is off until it fits.
    const route = section(page, 'Playground turn');
    await route.getByLabel('Requests the agent repeats by itself').fill('0');
    await expect(route.getByRole('alert').filter({ hasText: 'OpenCode and Codex cannot pass this on' })).toBeVisible();
    await expect(route.getByRole('button', { name: 'Save route for Playground turn' })).toBeDisabled();
    await route.getByRole('group', { name: 'Allowed agents' }).getByLabel('OpenCode').uncheck();
    await route.getByRole('group', { name: 'Allowed agents' }).getByLabel('Codex').uncheck();
    await expect(route.getByRole('alert').filter({ hasText: 'cannot pass this on' })).toHaveCount(0);

    await expect(route).toContainText('No fallback. A turn whose model cannot be used does not start.');
    // The page says what a fallback on another agent or provider does, and what each agent can be set to.
    await expect(route.locator('[data-slot=fallback-behaviour]')).toContainText('runs in a new sandbox for that provider');
    await expect(route.getByRole('list', { name: 'Settings each agent supports, for Playground turn' })).toContainText('Codex: effort low, medium, high; no answer-size setting');
    await expect(section(page, 'Model availability')).toContainText('It is kept in Redis, so it survives a restart of the API.');
    await choose(page, route, 'Add a fallback', /Claude Code.*Claude Haiku 5\.5/);
    await expect(route.getByRole('button', { name: /^Remove.*Claude Haiku 5\.5/ })).toBeVisible();
    await choose(page, route, 'Effort', 'high');
    await route.getByRole('button', { name: 'Save route for Playground turn' }).click();
    await expect(route.getByRole('status')).toContainText('The route for Playground turn was saved.');

    // What would run, without running it.
    const trying = section(page, 'Try a route');
    await choose(page, trying, 'Operation', 'Playground turn');
    await choose(page, trying, 'Agent and model', /Claude Code.*Claude Sonnet 5\.5/);
    await trying.getByRole('button', { name: 'Show what would run' }).click();
    const preview = trying.locator('[data-slot=route-preview]');
    await expect(preview).toContainText('Claude Sonnet 5.5: would be used');
    await expect(preview).toContainText('high');
    await shot(page, '30-admin-model-routing');
    await expectNoAccessibilityViolations(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(route.getByRole('button', { name: 'Save route for Playground turn' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expectNoAccessibilityViolations(page);
    await page.setViewportSize({ width: 1440, height: 900 });

    // The scripted outage: the provider answers 503 for the requested model only.
    await openAdminScreen(page, 'Playground');
    await page.getByRole('button', { name: 'Start run' }).click();
    await composer(page).fill(`${DOWN}:${SONNET} Say hello.`);
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(conversation(page).getByText(REPLY)).toBeVisible();
    await expect(usageLine(page)).toContainText(
      'Answered by Claude Code with Claude Haiku 5.5 because Claude Code with Claude Sonnet 5.5 could not be used (provider answered with an outage)',
    );
    await expect(usageLine(page)).toContainText('Effort high');
    await shot(page, '31-playground-fallback');
    await expectNoAccessibilityViolations(page);

    // The outage answer is counted against the model that gave it, and against no other.
    await openAdminScreen(page, 'Model Routing');
    const availability = section(page, 'Model availability');
    await expect(availability.getByRole('row', { name: /Claude Sonnet 5\.5/ })).toContainText('1');
    await expect(availability.getByRole('row', { name: /Claude Haiku 5\.5/ })).toContainText('0');
  } finally {
    await page.request.put('/api/admin/routing/routes/playground', { data: before });
    await page.request.post('/api/admin/routing/availability/reset', { data: { key: `anthropic/${SONNET}` } });
  }
});
